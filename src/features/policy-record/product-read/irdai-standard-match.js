// IRDAI standard exclusion match (TPR W3e). Finds insurer exclusion clauses that print the regulator's standard wording
// (IRDAI 2019, Excl04 to Excl18) word for word, so the clause can be stored with trust 'regulator_standard' instead of a model read.
// Why: a clause that is the regulator's own text needs no model and no human to say what it excludes; the source is the regulator.
// Why so strict: a wrong mark puts a false "standard exclusion" note on an answer (it never sets a verdict). So a match is the whole clause after one closed
// normalisation, never a prefix, a part of a body or a fuzzy compare, and any sign in the document that the insurer changes,
// waives or narrows the exclusion refuses the mark (cautious refusals are accepted).
// FOR LEGAL REVIEW: the cited "standard exclusion" note built from a match, and the guard word lists below.
//
// Pure: no I/O, no clock, no model call. Input is the public wording text layer (pages) and, optionally, the model rows already
// read for the same document (a reader that disagrees refuses the mark).
import { IRDAI_STANDARD_EXCLUSIONS } from './irdai-standard-exclusions.js';
import { EXCL_CODE_TO_TERM_KEY, REGULATOR_RELATED_KEYS } from '../../../contracts/policy-terms.js';

export const IRDAI_MATCH_VERSION = 'irdai-match/v2';
// D1: exclusion terms only. Excl01 to Excl03 are waits (wait.ped, wait.specific, wait.initial) and Excl02 is an open list.
export const IRDAI_MATCH_CODES = Object.freeze(['04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18']);

const ITEM = '\u00b6'; // marker: a line that starts with an enumerator (an item start)
const LINE = '\u21b5'; // marker: a line that starts without an enumerator

// ---- normalisation (D2): the closed list N1 to N5, nothing else ----------------------------------------------------------
// N1 soft hyphen U+00AD is removed.
// N2 line-break hyphen join: a letter, '-', the line break, then a lower-case letter -> the break is removed, the hyphen kept
//    ("co-\nmorbidities" -> "co-morbidities"; "treat-\nment" -> "treat-ment", which then does not match).
// N3 an enumerator at a line start, from ENUMERATOR below, is removed and the line is marked as an item start.
// N4 every run of white space (line breaks, tabs, no-break space) becomes one space.
// N5 the {D} slot of the standard text takes exactly one duration token: 1 to 3 digits, a space, days|months|years.
// Not in the list, so it never happens: case folding, quote or dash folding, spelling, punctuation or slash spacing.
export const ENUMERATOR = new RegExp([
  '^(?:[A-Za-z]|\\d{1,2})(?:\\.(?:[A-Za-z]{1,4}|\\d{1,2})){1,3}\\.?(?=\\s|[A-Z])', // multi-level: "E.l.7.", "2.1", "E.l.15.Refractive"
  '^\\(?(?:[ivxlc]{1,6}|[IVXLC]{1,6}|[a-z]|[A-Z]|\\d{1,2})[.)](?=\\s)', // "a)", "(a)", "a.", "iv.", "(iii)", "4)", "A."
  '^[\u2022\u25aa\u25cf\u25e6\u27a2\u25b8\u25a0\uf0b7\uf0a7](?=\\s|\\S)', // bullets
  '^[-\u2013](?=\\s)', // a dash used as a bullet
].join('|'));

/**
 * Normalises a text layer. Returns { s, map, tokens }: s holds ITEM or LINE before every line, map[i] is the index in `text`
 * of s[i], tokens lists the enumerator of every ITEM marker in order with its index in s.
 */
export function normaliseText(text) {
  const raw = String(text).replace(/[\u00b6\u21b5]/g, ' ');
  const out = [];
  const map = [];
  const tokens = [];
  const lines = [];
  let at = 0;
  for (const line of raw.split('\n')) { lines.push({ line, at }); at += line.length + 1; }
  const emit = (ch, index) => {
    const space = /\s/.test(ch);
    if (space) { if (out.length === 0 || out[out.length - 1] === ' ') return; out.push(' '); map.push(index); return; }
    out.push(ch); map.push(index);
  };
  let joinNext = false;
  for (let n = 0; n < lines.length; n += 1) {
    const { line, at: base } = lines[n];
    let i = 0;
    while (i < line.length && /\s/.test(line[i])) i += 1;
    if (!joinNext) {
      emit(' ', base);
      const rest = line.slice(i);
      const enumerator = ENUMERATOR.exec(rest);
      if (enumerator && rest.length > enumerator[0].length) {
        tokens.push({ token: enumerator[0], at: out.length });
        out.push(ITEM); map.push(base + i);
        i += enumerator[0].length;
      } else {
        out.push(LINE); map.push(base + i);
      }
      emit(' ', base + i);
    }
    let end = line.length;
    while (end > i && /\s/.test(line[end - 1])) end -= 1;
    // N2: keep the hyphen, drop the break, when the next line starts with a lower-case letter.
    const next = lines[n + 1]?.line.trimStart() ?? '';
    joinNext = end > i && line[end - 1] === '-' && /[A-Za-z]/.test(line[end - 2] ?? '') && /^[a-z]/.test(next);
    for (let k = i; k < end; k += 1) if (line[k] !== '\u00ad') emit(line[k], base + k);
    if (joinNext) {
      // skip the leading spaces of the next line so the hyphen joins the next word directly
      const nextLine = lines[n + 1];
      let j = 0;
      while (j < nextLine.line.length && /\s/.test(nextLine.line[j])) j += 1;
      lines[n + 1] = { line: nextLine.line.slice(j), at: nextLine.at + j };
    }
  }
  while (out.length > 0 && out[out.length - 1] === ' ') { out.pop(); map.pop(); }
  // leading space
  if (out[0] === ' ') { out.shift(); map.shift(); for (const token of tokens) token.at -= 1; }
  return { s: out.join(''), map, tokens };
}

// ---- the standard clause as a pattern ---------------------------------------------------------------------------------
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const collapse = text => String(text).replace(/\s+/g, ' ').trim();
const SP = ` (?:${LINE} )?`; // a space in the standard text: the insurer may break the line there, never start an item
const BOUNDARY = ` (?:[${ITEM}${LINE}] )?`; // between two standard sub-items: a new line or a new item is allowed
const SLOT = `(\\d{1,3}${SP}(?:days|months|years))`;
const JOIN = `(?: ?[:\\-\u2013\u2014.])? ?(?:[${ITEM}${LINE}] )?`; // between name, mark and body
// The code mark: '(Code- Excl04)', 'Code – Excl 04', '(Excl04)'. The code is two digits.
const markRe = code => `\\(?(?:Code ?[-\u2013\u2014:]? ?)?Excl ?${code}\\)?`;
const textRe = text => escapeRegex(collapse(text)).split(' ').join(SP).replace(/\\\{D\\\}|\{D\}/g, SLOT);
const bodyRe = body => body.map(item => textRe(item.replace(/^\u2022 /, ''))).join(BOUNDARY);
const NAME_PREFIX = 'Exclusion Name: ';

function clausePatterns(code, { caseFold }) {
  const entry = IRDAI_STANDARD_EXCLUSIONS[code];
  const flags = caseFold ? 'gi' : 'g';
  const body = bodyRe(entry.body);
  const mark = markRe(code);
  const start = `([${ITEM}${LINE}]) `;
  if (entry.name === '') {
    return [new RegExp(`${start}${body}${JOIN}${mark}`, flags), new RegExp(`${start}${mark}${JOIN}${body}`, flags)];
  }
  const bare = entry.name.startsWith(NAME_PREFIX) ? entry.name.slice(NAME_PREFIX.length) : entry.name;
  const name = `(?:${textRe(NAME_PREFIX)}${SP})?${textRe(bare)}`;
  return [new RegExp(`${start}${name}${JOIN}${mark}${JOIN}${body}`, flags), new RegExp(`${start}${name}${JOIN}${body}${JOIN}${mark}`, flags)];
}

// GUARD BLOCK 1 of 2 START (lists and sentence helpers). Lead fix round swaps blocks 1 and 2 together; keep the exports unchanged.
// ---- guard lists (D4), closed ------------------------------------------------------------------------------------------
// Words that show the insurer changes, waives or narrows an exclusion. Matched case-insensitively on word boundaries.
export const MODIFIER_SIGNALS = Object.freeze([
  'add-on', 'addon', 'add on', 'optional', 'rider', 'buy back', 'buy-back', 'buyback', 'waive', 'waived', 'waiver', 'not applicable',
  'shall not apply', 'does not apply', 'will not apply', 'covered', 'cover', 'covers', 'payable', 'we will pay', 'benefit', 'reduced',
  'except', 'however', 'subject to', 'unless', 'provided', 'plan', 'variant', 'limit', 'sub-limit', 'up to', 'upto', 'not', 'no', 'never',
  'nil', 'deleted', 'removed', 'notwithstanding',
  "paid","pay","pays","reimburse","reimbursed","reimbursable","admissible","indemnified","indemnify","honoured","honored","included","eligible","allowed","considered","relaxed","extended","lifted","withdrawn","inapplicable","inoperative","settled","won't","wont","nahi","other than","bought back",
]);
// A sentence about exclusions in general that changes them (G7).
export const GLOBAL_SIGNALS = Object.freeze([
  'waive', 'waived', 'waiver', 'not applicable', 'shall not apply', 'does not apply', 'will not apply', 'not apply', 'buy back', 'buy-back',
  'buyback', 'add-on', 'optional', 'deleted', 'removed', 'notwithstanding', 'covered under', 'shall be covered', 'are covered', 'is covered',
  "inapplicable","inoperative","relaxed","lifted","withdrawn","won't apply","paid","pays","reimbursed","nahi","bought back","not be applicable",
]);
// Words that name each exclusion (G3).
export const NAME_WORDS = Object.freeze({
  '04': ['investigation', 'evaluation'],
  '05': ['rest cure', 'rehabilitation', 'respite', 'custodial', 'palliative', 'hospice', 'terminally ill'],
  '06': ['obesity', 'weight control', 'bariatric', 'weight loss'],
  '07': ['change-of-gender', 'change of gender', 'sex reassignment', 'transgender', 'gender reassignment', 'gender affirmation'],
  '08': ['cosmetic', 'plastic surgery'],
  '09': ['hazardous', 'adventure sport', 'adventure sports', 'para-jumping', 'rock climbing', 'rock climber', 'mountaineering', 'rafting', 'motor racing', 'horse racing', 'scuba diving', 'hand gliding', 'sky diving', 'deep-sea diving'],
  10: ['breach of law', 'criminal intent'],
  11: ['excluded provider', 'excluded providers', 'excluded hospital', 'excluded hospitals'],
  12: ['alcoholism', 'alcohol', 'substance abuse', 'addictive', 'drug abuse'],
  13: ['hydro', 'hydros', 'nature cure', 'spa', 'spas'],
  14: ['dietary supplement', 'dietary supplements', 'vitamin', 'vitamins'],
  15: ['refractive', 'dioptre', 'dioptres', 'eye sight', 'eyesight', 'spectacle', 'spectacles', 'contact lens', 'contact lenses', 'lasik'],
  16: ['unproven'],
  17: ['sterility', 'infertility', 'contraception', 'sterilization', 'sterilisation', 'ivf', 'surrogacy', 'assisted reproduction'],
  18: ['maternity', 'childbirth', 'pregnancy', 'caesarean', 'miscarriage', 'delivery', 'deliveries'],
});

const phraseRe = phrases => new RegExp(`(?<![A-Za-z0-9])(?:${phrases.map(p => escapeRegex(p).replace(/ /g, '\\s+')).join('|')})(?![A-Za-z0-9])`, 'i');
const MODIFIER_RE = phraseRe(MODIFIER_SIGNALS);
const GLOBAL_RE = phraseRe(GLOBAL_SIGNALS);
const EXCLUSION_NOUN_RE = /(?<![A-Za-z])exclusions?(?![A-Za-z])/i;
const NAME_RES = Object.fromEntries(Object.entries(NAME_WORDS).map(([code, words]) => [String(code).padStart(2, '0'), phraseRe(words)]));
const codeRefRe5 = code => new RegExp(`exc[lI1](?![a-z])\\s*[.\\-\u2013:]?\\s*0?${Number(code)}(?!\\d)`, 'gi');
const ANY_CODE_RE = /excl\s*\.?\s*\d{1,2}(?!\d)/i;

// Regulator sentences (all of Excl01 to Excl18, names too) are ignored by the scans: the standard text must not refuse itself.
const unitKey = text => collapse(text).toLowerCase().replace(/^[\s:;,.\-]+|[\s:;,.\-]+$/g, '');
const splitUnits = text => String(text).split(/(?<=[.;:?!])\s+/).map(unitKey).filter(Boolean);
const REGULATOR_UNITS = (() => {
  const exact = new Set();
  const slotted = [];
  for (const [code, entry] of Object.entries(IRDAI_STANDARD_EXCLUSIONS)) {
    if (['01', '02', '03'].includes(code)) continue;
    for (const piece of [entry.name, ...(entry.name.startsWith(NAME_PREFIX) ? [entry.name.slice(NAME_PREFIX.length)] : []), ...entry.body.map(item => item.replace(/^\u2022 /, ''))]) {
      for (const unit of splitUnits(piece)) {
        if (unit.includes('{d}')) slotted.push(new RegExp(`^${escapeRegex(unit).replace(/\\\{d\\\}|\{d\}/g, '\\d{1,3} (?:days|months|years)')}$`));
        else exact.add(unit);
      }
    }
  }
  return { exact, slotted };
})();
const isRegulatorUnit = key => REGULATOR_UNITS.exact.has(key) || REGULATOR_UNITS.slotted.some(re => re.test(key));

// Units of the normalised text: sentences. A unit runs across plain line wraps and ends at a sentence end, at an item start and at
// every exact standard span edge (`cuts`), so a unit is either wholly standard text or wholly insurer text. Each keeps [start, end) in s.
function unitsOf(s, cuts = [], ends = /[.;:?!]/) {
  const edges = new Set([0, s.length, ...cuts]);
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === ITEM) edges.add(i);
    else if (ends.test(s[i]) && s[i + 1] === ' ') edges.add(i + 1);
  }
  const sorted = [...edges].filter(edge => edge >= 0 && edge <= s.length).sort((x, y) => x - y);
  const units = [];
  for (let n = 0; n + 1 < sorted.length; n += 1) {
    const [start, end] = [sorted[n], sorted[n + 1]];
    const text = s.slice(start, end).replace(new RegExp(`[${ITEM}${LINE}]`, 'g'), ' ').replace(/\s+/g, ' ').trim();
    if (text !== '') units.push({ start, end, text, key: unitKey(text) });
  }
  return units.filter(unit => unit.key !== '');
}
// Lines of the normalised text (pieces between markers), for the clause-continues and heading checks.
function linesOf(s) {
  const lines = [];
  const re = new RegExp(`([${ITEM}${LINE}]) ?([^${ITEM}${LINE}]*)`, 'g');
  for (const line of s.matchAll(re)) lines.push({ marker: line[1], start: line.index, end: line.index + line[0].length, text: line[2].trim() });
  return lines;
}

// A running header or footer: the same line (digits blanked) on at least 3 pages and on at least a third of the pages.
function runningLines(pages) {
  const seen = new Map();
  for (const page of pages) {
    for (const line of new Set(String(page.text).split('\n').map(l => collapse(l).replace(/\d+/g, '#')).filter(Boolean))) seen.set(line, (seen.get(line) ?? 0) + 1);
  }
  const floor = Math.max(3, Math.ceil(pages.length / 3));
  return new Set([...seen].filter(([, count]) => count >= floor).map(([line]) => line));
}

// GUARD BLOCK 1 of 2 END
// ---- matching ----------------------------------------------------------------------------------------------------------
const STATUS_EXCLUDED = 'not_covered';

/**
 * Scans one document. `pages` is [{ page_number, page_sha256, text }] in order. `modelRows` is the model replies' rows for the
 * same document ({ term_key, status, conditions, exceptions }). Returns { version, codes: { [code]: result } } where result is
 * { code, termKey, match, marked, reasons, evidence, slots, span, quote, pageNumber, pageSha256, charStart, charEnd }.
 * `match` is the D2 exact match; `marked` is true only when the match survives every D4 guard (reasons empty).
 */
export function matchDocument({ pages, modelRows = [], caseFold = false, codes = IRDAI_MATCH_CODES } = {}) {
  const pageList = Array.isArray(pages) ? pages : [];
  const text = pageList.map(page => String(page.text)).join('\n');
  const pageStarts = [];
  { let at = 0; for (const page of pageList) { pageStarts.push(at); at += String(page.text).length + 1; } }
  const { s, map, tokens } = normaliseText(text);
  const lines = linesOf(s);
  const g1s = s.replace(/[\uff10-\uff19]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xfee0)).replace(/[\u200b-\u200d\u2060\ufeff\u00b6\u21b5]/g, ' ');
  const running = runningLines(pageList);
  const isRunning = line => running.has(collapse(line.text).replace(/\d+/g, '#'));
  const tokenAt = new Map(tokens.map(t => [t.at, t]));
  const nextReal = line => lines.find(other => other.start > line.start && !isRunning(other));

  // Pass 1 (D2): every exact span of every code, so the guards can tell standard text from insurer text.
  const spansByCode = new Map();
  for (const code of codes) {
    const entry = IRDAI_STANDARD_EXCLUSIONS[code];
    if (!entry || entry.openList) continue;
    const found = new Map();
    for (const pattern of clausePatterns(code, { caseFold })) {
      for (const m of s.matchAll(pattern)) found.set(`${m.index}:${m.index + m[0].length}`, { start: m.index, end: m.index + m[0].length, marker: m[1], slots: m.slice(2).filter(Boolean) });
    }
    if (found.size > 0) spansByCode.set(code, [...found.values()].sort((a, b) => a.start - b.start));
  }
  const allSpans = [...spansByCode.values()].flat();
  // Running header and footer lines are their own units (cut at their edges), so boilerplate never joins a nearby sentence.
  const runningCuts = lines.filter(isRunning).flatMap(line => [line.start, line.end]);
  const units = unitsOf(s, [...allSpans.flatMap(span => [span.start, span.end]), ...runningCuts]);
  // The sentence scan also cuts at ';' so a modifier after a semicolon cannot hide inside a longer unit.
  const scanUnits = unitsOf(s, [...allSpans.flatMap(span => [span.start, span.end]), ...runningCuts], /[.;?!]/);
  const inAnySpan = (start, end) => allSpans.some(span => start >= span.start && end <= span.end);
  const lineIsRegulator = line => units.some(unit => unit.start < line.end && unit.end > line.start && isRegulatorUnit(unit.key));

  // G7: a sentence anywhere that names exclusions (the noun) next to a modifier changes exclusions in general and refuses every
  // code, unless its only references are Excl codes (G1 refuses those codes) or one multi-level item id printed exactly once in
  // the document whose item is not a matched standard clause.
  const waitBlocks = [];
  for (let n = 0; n < lines.length; n += 1) {
    if (!/excl(?![a-z])\s*[.\-\u2013]?\s*0?[123](?!\d)/i.test(lines[n].text)) continue;
    let m = n + 1; while (m < lines.length && !ANY_CODE_RE.test(lines[m].text) && !isHeading(lines[m], () => false, lines[m + 1])) m += 1;
    waitBlocks.push([lines[n].start, m < lines.length ? lines[m].start : s.length]);
  }
  const globalUnit = scanUnits.find(unit => {
    if (waitBlocks.some(([a, b]) => unit.start >= a && unit.start < b) && /\bthis\s+exclusion\b/i.test(unit.text) && !/exclusions/i.test(unit.text)) return false;
    if (!EXCLUSION_NOUN_RE.test(unit.text) || !GLOBAL_RE.test(unit.text) || isRegulatorUnit(unit.key) || inAnySpan(unit.start, unit.end)) return false;
    // A unit whose only exclusion words are Excl code references ("exclusion code (Code-Excl 06) ... deleted") is left to G1.
    const withoutCodes = unit.text.replace(/\(?\s*code\s*[-\u2013:]?\s*excl(?![a-z])\s*[.\-\u2013]?\s*\d{1,2}\s*\)?/gi, ' ')
      .replace(/excl(?![a-z])\s*[.\-\u2013]?\s*\d{1,2}/gi, ' ').replace(/exclusion\s+codes?/gi, ' ');
    if (ANY_CODE_RE.test(unit.text) && !EXCLUSION_NOUN_RE.test(withoutCodes)) return false;
    const refs = [...unit.text.matchAll(/(?:exclusions?\s+(?:no\.?\s*)?|,\s*|\band\s+|\bor\s+)([A-Z](?:\.[A-Za-z0-9]{1,4}){1,3})(?![A-Za-z0-9])/gi)].map(m => m[1].replace(/\.$/, ''));
    // A unit that only points at another numbered item of the same wording (not at one of our own clauses) is not a modifier of ours.
    if (refs.length > 0 && refs.every(id => { const owners = tokens.filter(t => t.token.replace(/\.$/, '') === id); return owners.length === 1 && !allSpans.some(span => span.start === owners[0].at); })) return false;
    return true;
  });

  const results = {};
  for (const code of codes) {
    const termKey = EXCL_CODE_TO_TERM_KEY[code];
    const result = { code, termKey, match: false, marked: false, reasons: [], evidence: [], slots: [], span: null, quote: null, pageNumber: null, pageSha256: null, charStart: null, charEnd: null };
    results[code] = result;
    const refuse = (reason, detail = '') => { result.reasons.push(reason); result.evidence.push({ reason, text: String(detail ?? '').slice(0, 220) }); };
    const entry = IRDAI_STANDARD_EXCLUSIONS[code];
    if (!entry || entry.openList) { refuse('open_list'); continue; }
    const spans = spansByCode.get(code);
    if (!spans) { refuse('no_exact_match'); continue; }
    const [span] = spans;
    result.match = true;
    result.span = { start: span.start, end: span.end };
    result.slots = span.slots;

    // G1: the code printed anywhere outside its exact copies (a second, different print, a note, a table that names it).
    // GUARD BLOCK 2 of 2 START (per-code guards G1 to G7 and the cross-key check; D2 adds G4b)
    const inOwn = index => spans.some(one => index >= one.start && index < one.end);
    for (const ref of g1s.matchAll(codeRefRe5(code))) if (!inOwn(ref.index)) { refuse('code_elsewhere', s.slice(Math.max(0, ref.index - 100), ref.index + 60)); break; }
    // N5: every {D} slot of one clause takes the same duration.
    if (new Set(span.slots.map(collapse)).size > 1) refuse('slots_differ', span.slots.join('|'));

    for (const one of spans) {
      // Start: an item start, or a plain line right after a line holding a code mark, or right after an exclusions heading.
      if (one.marker === LINE) {
        const before = lines.filter(line => line.start < one.start && !isRunning(line)).at(-1);
        const ok = before && (ANY_CODE_RE.test(before.text) || isHeading(before, lineIsRegulator, nextReal(before)));
        if (!ok) refuse('clause_start_unclear', before?.text);
      }
      // End (G2): the clause ends at a line end, and the next real line is a coded line, a heading, or an item of another kind.
      const tail = s.slice(one.end);
      if (!/^\s*$/.test(tail) && !new RegExp(`^ [${ITEM}${LINE}]`).test(tail)) { refuse('clause_continues', tail.slice(0, 120)); continue; }
      const next = lines.find(line => line.start >= one.end && !isRunning(line));
      if (!next) continue;
      const coded = ANY_CODE_RE.test(next.text);
      if (next.marker === LINE) {
        if (!coded && !isHeading(next, lineIsRegulator, nextReal(next))) refuse('clause_continues', next.text);
        else if (!coded && MODIFIER_RE.test(next.text.replace(EXCLUSION_NOUN_RE, ' '))) refuse('next_line_modifier', next.text);
        continue;
      }
      const innerKinds = tokens.filter(t => t.at > one.start && t.at < one.end).map(t => kindOf(t.token));
      const startKind = one.marker === ITEM ? kindOf(tokenAt.get(one.start)?.token ?? '') : 'line';
      const nextKind = kindOf(tokenAt.get(next.start)?.token ?? '');
      // The specific reason (extra sub-item, sibling with a modifier) is recorded first so the refusal keeps its precise label;
      // next_item_modifier is the catch-all for an uncoded next item that carries a modifier, whatever its kind.
      if (!coded && innerKinds.includes(nextKind) && nextKind !== startKind) { refuse('extra_sub_item', next.text); continue; }
      if (!coded && nextKind === startKind && MODIFIER_RE.test(next.text) && !lineIsRegulator(next)) refuse('sibling_modifier', next.text);
      if (!coded && !allSpans.some(sp => sp.start === next.start) && !lineIsRegulator(next) && MODIFIER_RE.test(next.text)) refuse('next_item_modifier', next.text);
    }

    // P: the nearest heading before the clause names exclusions and carries no modifier; a lead-in line (ending ':') between the
    // heading and the clause that is insurer text (not standard text, not the first line after a coded line) carries no modifier.
    for (const one of spans.slice(1)) {
      const pr = lines.filter(line => line.start < one.start && !isRunning(line));
      for (let n = pr.length - 1; n >= 0; n -= 1) if (isHeading(pr[n], lineIsRegulator, nextReal(pr[n]))) { if (MODIFIER_RE.test(pr[n].text.replace(/not\s+covered/gi, ' ').replace(EXCLUSION_NOUN_RE, ' '))) refuse('heading_modifier', pr[n].text); break; }
    }
    const prior = lines.filter(line => line.start < span.start && !isRunning(line));
    let headingAt = -1;
    for (let n = prior.length - 1; n >= 0; n -= 1) if (isHeading(prior[n], lineIsRegulator, nextReal(prior[n]))) { headingAt = n; break; }
    if (headingAt < 0) refuse('no_exclusion_heading');
    else {
      const heading = prior[headingAt];
      if (MODIFIER_RE.test(heading.text.replace(/not\s+covered/gi, ' ').replace(EXCLUSION_NOUN_RE, ' '))) refuse('heading_modifier', heading.text);
      for (let n = headingAt + 1; n < prior.length; n += 1) {
        const line = prior[n];
        if (!/:\s*[-\u2013]?$/.test(line.text) || ANY_CODE_RE.test(line.text) || inAnySpan(line.start, line.end) || lineIsRegulator(line)) continue;
        // A lead-in that belongs to a coded clause (its item, walking back over plain lines, opens on a coded line) is that
        // clause's own text, not a heading over the list.
        let head = n;
        while (head > headingAt + 1 && prior[head].marker === LINE && !ANY_CODE_RE.test(prior[head].text)) head -= 1;
        if (head !== n && ANY_CODE_RE.test(prior[head].text)) continue;
        if (MODIFIER_RE.test(line.text)) { refuse('lead_in_modifier', line.text); break; }
      }
    }

    // G3: any sentence outside the standard text that names this exclusion next to a modifier word.
    const nameRe = NAME_RES[code] ?? null; // Excl01 and Excl03 (report only) have no name list
    const named = nameRe && scanUnits.find(unit => !inAnySpan(unit.start, unit.end) && nameRe.test(unit.text) && MODIFIER_RE.test(unit.text) && !isRegulatorUnit(unit.key));
    if (named) refuse('name_signal_elsewhere', named.text);
    else if (nameRe && true) { const amt = scanUnits.find(unit => !inAnySpan(unit.start, unit.end) && nameRe.test(unit.text) && /(?:\bRs\.?|\bINR|\u20b9)\s*[\d,]+/i.test(unit.text) && !isRegulatorUnit(unit.key)); if (amt) refuse('name_amount_elsewhere', amt.text); }
    if (nameRe && !result.reasons.includes('name_signal_elsewhere')) {
      const real = lines.filter(l => !isRunning(l));
      for (let n = 0; n < real.length; n += 1) {
        const l = real[n]; if (inAnySpan(l.start, l.end) || !nameRe.test(l.text) || l.text.split(/\s+/).length > 8 || /\.$/.test(l.text) || lineIsRegulator(l)) continue;
        const win = real.slice(n + 1, n + 3).filter(x => !inAnySpan(x.start, x.end) && !lineIsRegulator(x));
        const hitLine = win.find(x => MODIFIER_RE.test(x.text) || /(?:\bRs\.?|\bINR|\u20b9)\s*[\d,]+/i.test(x.text));
        if (hitLine) { refuse('name_heading_window', l.text + ' / ' + hitLine.text); break; }
      }
    }
    if (globalUnit) refuse('exclusions_modified_doc', globalUnit.text);

    // G4: a model reader that read this term in any other way (another status, unclear, a condition or an exception).
    const readRows = (Array.isArray(modelRows) ? modelRows : []).filter(row => row && row.term_key === termKey);
    if (readRows.some(row => row.status !== STATUS_EXCLUDED || (Array.isArray(row.conditions) && row.conditions.length > 0)
      || (Array.isArray(row.exceptions) && row.exceptions.length > 0))) refuse('reader_conflict', JSON.stringify(readRows.map(row => [row.reader, row.status])));
    // G4b (cross-key): a read of a related cover term (e.g. maternity cover next to the Excl18 maternity exclusion) that says anything
    // but "not covered / not stated" means the policy may pay for what the exclusion names, so the regulator text is not trusted alone.
    const relatedKeys = REGULATOR_RELATED_KEYS[termKey] ?? [];
    const relatedRows = (Array.isArray(modelRows) ? modelRows : []).filter(row => row && relatedKeys.includes(row.term_key)
      && row.status !== 'not_covered' && row.status !== 'not_stated');
    if (relatedRows.length > 0) refuse('related_cover_read', JSON.stringify(relatedRows.map(row => [row.term_key, row.status])));
    // GUARD BLOCK 2 of 2 END

    // Citation: the clause start in its page text, at most 200 code points, never past the page end or the clause end.
    const origin = map[span.start + 2] ?? map[span.start];
    const pageIndex = Math.max(0, pageStarts.findLastIndex(start => start <= origin));
    const page = pageList[pageIndex];
    const pageText = String(page.text);
    const from = origin - pageStarts[pageIndex];
    const to = Math.min(pageText.length, map[span.end - 1] + 1 - pageStarts[pageIndex]);
    const quote = [...pageText.slice(from, to)].slice(0, 200).join('');
    result.pageNumber = page.page_number;
    result.pageSha256 = page.page_sha256;
    result.charStart = [...pageText.slice(0, from)].length;
    result.charEnd = result.charStart + [...quote].length;
    result.quote = quote;
    if ([...quote].length < 12) refuse('quote_short', quote);
    result.reasons = [...new Set(result.reasons)];
    result.marked = result.reasons.length === 0;
  }
  return { version: IRDAI_MATCH_VERSION, codes: results };
}

// A heading line: names exclusions (the noun), at most 12 words, starts with a capital or digit, holds no sentence or clause break, does
// not end in a full stop, holds no
// code mark, is not part of a standard sentence, and the next line does not run on in lower case.
function isHeading(line, lineIsRegulator, nextLine) {
  const t = line.text;
  if (nextLine && nextLine.marker === LINE && /^[a-z]/.test(nextLine.text)) return false; // a sentence that runs on
  return EXCLUSION_NOUN_RE.test(t) && t.split(/\s+/).length <= 12 && /^[A-Z0-9]/.test(t) && !/[.;,]\s/.test(t) && !/\.$/.test(t) && !ANY_CODE_RE.test(t) && !lineIsRegulator(line);
}

function kindOf(token) {
  const t = String(token).replace(/[().]/g, '');
  if (t === '') return 'none';
  if (/\./.test(String(token).replace(/\.$/, '')) && /\.[A-Za-z0-9]/.test(token)) return 'multi';
  if (/^\d+$/.test(t)) return 'digit';
  if (/^[ivxlc]{2,}$/.test(t)) return 'roman';
  if (/^[IVXLC]{2,}$/.test(t)) return 'ROMAN';
  if (/^[ivx]$/.test(t)) return 'roman';
  if (/^[a-z]$/.test(t)) return 'alpha';
  if (/^[IVX]$/.test(t)) return 'ROMAN';
  if (/^[A-Z]$/.test(t)) return 'ALPHA';
  return 'bullet';
}

/**
 * Builds the product_term_reads row for one marked code (D3, D7). Trust 'regulator_standard' and reader 'irdai_match' need
 * migration 098 (see W3e-design.md); until then this row is refused by the 096 CHECKs.
 */
export function regulatorRow({ fssVersionId, documentSha256, result, catalogueVersion }) {
  if (!result || result.marked !== true) return null;
  return {
    fss_version_id: fssVersionId, document_sha256: documentSha256, term_key: result.termKey, status: STATUS_EXCLUDED,
    trust: 'regulator_standard', reader: 'irdai_match', agree_count: 1, guard_flags: [], value_json: { kind: 'none' }, headline: true,
    conditions: [], exceptions: [], scope_note: `IRDAI standard exclusion Excl${result.code} (2019 guidelines), printed word for word.`,
    page_number: result.pageNumber, page_sha256: result.pageSha256, quote: result.quote, char_start: result.charStart, char_end: result.charEnd,
    catalogue_version: catalogueVersion,
  };
}
