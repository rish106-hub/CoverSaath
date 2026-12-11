import { createHash, createHmac, randomBytes } from 'node:crypto';
import { CLAUSE_KINDS, FINDING_STATES, QUESTION_CONSENT_SCOPE } from '../../contracts/policy-evidence.js';
import { INVESTIGATION_VERSION, buildClauses, investigate, looksLikeSchedule } from '../../features/policy-evidence/index.js';
import { packCacheKey, signatureFor } from './reference-data-port.js';
import { documentReadState } from './readable-document.js';
import { extractFields, flattenBlock, tableRows, FIELD_NAMES, FIELD_SPECS } from '../../features/ai-analysis/eval-extractor.js';

// Answers one question about a case's policy documents: stored OCR blocks become clauses, the
// privacy-gated clauses go to Gemini through the injected model call, code validates and assembles a cited
// conditional answer, and one immutable answer row is committed after consent is re-checked. The answer is
// evidence with unknowns, never a coverage decision. Off unless POLICY_EVIDENCE_ENABLED=true.

const MAX_KNOWN_IDENTIFIERS = 200;
const MAX_IN_FLIGHT = 4;
const MAX_DOCUMENTS = 10;
// Upper bound of MAX_DOCUMENTS_PER_CASE (config.js); the case listing is read whole or not at all.
const MAX_CASE_DOCUMENTS = 1_000;
const SKIP_REASONS = Object.freeze({ OCR_PAGES_UNAVAILABLE: 'ocr_unavailable', OCR_PAGES_INCOMPLETE: 'ocr_incomplete', DOCUMENT_NOT_FOUND: 'not_found' });

export const evidenceEnabled = (env = process.env) => env.POLICY_EVIDENCE_ENABLED === 'true';
// Read-back of values and passages is a separate switch: it makes no model call and does not need
// POLICY_EVIDENCE_ENABLED, and enabling it never opens the paid question route.
export const readbackEnabled = (env = process.env) => env.DOCUMENT_READBACK_ENABLED === 'true';

// Fields read back to the owner. Identity fields (policy number, policyholder, insured members, premium) are
// deliberately absent and never returned; the first three are read internally only so they can be hidden. (Insured names are also stored,
// sealed and owner-scoped, in holding_members, migration 076; read-back never reads that store.)
const READBACK_TOPICS = Object.freeze({
  insurer: null, plan_name: null,
  policy_period_start: 'policy_period', policy_period_end: 'policy_period',
  base_sum_insured: 'sum_insured',
  room_rent_limit: 'room_rent', icu_limit: 'room_rent',
  co_payment: 'co_payment',
  initial_waiting_period: 'waiting_period', specified_disease_waiting_period: 'waiting_period', ped_waiting_period: 'waiting_period',
});
const READBACK_FIELD_NAMES = Object.freeze(Object.keys(READBACK_TOPICS));
const MAX_QUOTE_LENGTH = 160;
const MAX_VALUE_LENGTH = 60;
const HIDDEN = '[hidden]';
const READBACK_NOTICE = 'Read from your documents by a rule, not checked.';
const squash = text => String(text).replace(/\s+/g, ' ').trim();

// Identity strings of this document and household: the identity fields are extracted here only to be hidden, never
// returned, plus the household's known identifiers (names, numbers). A name also hides each of its words.
function identityTerms(pages, knownIdentifiers) {
  const terms = new Set();
  const add = value => {
    if (typeof value !== 'string') return;
    // A greeting such as "Dear Asha, your policy ..." can be captured whole by the extractor: only a short value is a name or number.
    const text = squash(value).replace(/[,;:.]+$/, '');
    if (text.length < 3 || text.length > MAX_VALUE_LENGTH) return;
    terms.add(text);
    if (/\p{L}\s+\p{L}/u.test(text)) for (const word of text.split(' ')) if (word.length >= 3 && /^\p{L}+$/u.test(word)) terms.add(word);
  };
  // These names are only collected to be hidden here; the sealed copy in holding_members (migration 076) is not a source for this list.
  let identity = {};
  try { identity = extractFields(pages, ['policy_number', 'policyholder_name', 'insured_members']); } catch { identity = {}; }
  for (const hit of Object.values(identity)) for (const value of [hit?.value, hit?.second?.value].flat()) add(value);
  for (const known of knownIdentifiers) add(known?.value);
  return [...terms].sort((x, y) => y.length - x.length);
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A term matches whatever separators sit between its parts: "SYN-PERS-410001" also hides "SYN PERS 410001" and "SYN/PERS/410001".
const termPattern = term => escapeRegExp(term).replace(/(?:\\?[\s\-_/.])+/g, '[\\s\\-_/.]+');
const hideIdentity = (text, terms) => terms.reduce((out, term) => out.replace(new RegExp(termPattern(term), 'giu'), HIDDEN), text);
const showsIdentity = (text, terms) => terms.some(term => text.toLowerCase().includes(term.toLowerCase()));

// Cut `text` to MAX_QUOTE_LENGTH characters around the first occurrence of `value`.
function cutAround(text, value) {
  if (text.length <= MAX_QUOTE_LENGTH) return text;
  const at = Math.max(0, text.indexOf(value));
  const start = Math.max(0, Math.min(at - Math.floor((MAX_QUOTE_LENGTH - value.length) / 2), text.length - MAX_QUOTE_LENGTH));
  return text.slice(start, start + MAX_QUOTE_LENGTH);
}

// The sentence of `line` that holds `value`.
function sentenceAround(line, value) {
  const at = line.indexOf(value);
  if (at < 0) return null;
  const before = Math.max(line.lastIndexOf('. ', at), line.lastIndexOf('! ', at), line.lastIndexOf('? ', at));
  const afterAt = line.slice(at + value.length).search(/[.!?](\s|$)/);
  return line.slice(before < 0 ? 0 : before + 2, afterAt < 0 ? line.length : at + value.length + afterAt + 1);
}

// The cited text, as little of it as will do. In a table block that is the matched label cell and value cell only
// (never the rest of the row, which can hold other fields), found by the field's own label pattern. In any other
// block it is the sentence holding the value. Null when it cannot be located with certainty.
function quoteFor(field, pages, hit, terms) {
  const block = pages.find(entry => entry.page === hit.page)?.blocks?.[hit.blockIndex];
  if (!block || typeof block.text !== 'string') return null;
  const value = squash(hit.value);
  let quote = null;
  if (block.tag === 'table') {
    const labels = FIELD_SPECS[field]?.labels;
    const candidates = [];
    for (const row of tableRows(block.text)) {
      row.forEach((cell, index) => {
        const text = squash(cell);
        if (!text || !text.includes(value)) return;
        const labelled = labels instanceof RegExp && row.some(entry => labels.test(entry));
        if (labelled) candidates.push({ row, index, exact: text === value });
      });
    }
    const best = candidates.find(entry => entry.exact) ?? candidates[0];
    if (!best) return null;
    const before = best.row.slice(0, best.index).map(squash).filter(Boolean).at(-1);
    const own = squash(best.row[best.index]);
    quote = before !== undefined && !(labels.test(own)) ? `${before} | ${own}` : own;
  } else {
    const line = flattenBlock(block).split('\n').map(squash).find(text => text.includes(value));
    quote = line ? sentenceAround(line, value) : null;
  }
  if (quote === null) return null;
  const hidden = hideIdentity(quote, terms);
  return hidden.includes(value) ? cutAround(hidden, value) : null;
}

function readbackFields(pages, knownIdentifiers) {
  const terms = identityTerms(pages, knownIdentifiers);
  const extracted = extractFields(pages, READBACK_FIELD_NAMES);
  return READBACK_FIELD_NAMES.map(field => {
    const hit = extracted[field];
    const unknown = { field, topic: READBACK_TOPICS[field], value: null, state: 'unknown', page: null, quote: null };
    if (typeof hit?.value !== 'string' || !hit.value.trim() || hit.state === 'unknown') return unknown;
    const value = squash(hit.value);
    // Fail closed: a value that is long, or that is or holds an identity string, is not shown.
    if (value.length > MAX_VALUE_LENGTH || showsIdentity(value, terms)) return unknown;
    return {
      field, topic: READBACK_TOPICS[field], value, state: hit.state,
      page: Number.isSafeInteger(hit.page) && hit.page >= 1 ? hit.page : null, quote: quoteFor(field, pages, { ...hit, value }, terms),
    };
  });
}

// Insurer wording passages (plan C4): public pack pages cached for the holding's linked version. A separate list, never mixed with own-document
// passages. The label is FOR LEGAL REVIEW.
export const INSURER_PASSAGE_SOURCE = 'insurer_wording';
export const INSURER_PASSAGE_LABEL = "From the insurer's wording, not checked";
const MAX_INSURER_VERSIONS = 5;

const PASSAGE_NOTICE = 'These are passages from your documents, not an answer or a claim decision.';
const MAX_SNIPPET_LENGTH = 280;
const MAX_TITLE_LENGTH = 120;
// Clauses of every kind except the schedule facts, which are where names, numbers and premiums sit.
const PASSAGE_KINDS = Object.freeze(CLAUSE_KINDS.filter(kind => kind !== 'schedule_fact'));
// Labels of identity and schedule data. A clause that holds one is not shown at all, whatever its kind: the clause
// classifier files a schedule table with a "waiting period" or rider row as something other than a schedule fact.
// Optional punctuation or spaces may follow a label, or none ("DOB 01-02-1990"), so the label alone decides.
const SEP = String.raw`\s*[:|\-\u2013]`;
const IDENTITY_LABELS = [
  String.raw`policy\s*(?:no|number|num|id|#)\b`, String.raw`policy\s*holder`, String.raw`proposer`, String.raw`nominee`,
  String.raw`(?:insured|member|customer|patient|beneficiary|employee)(?:\s*person'?s?)?\s*(?:name|id|no|number|ref(?:erence)?)\b`,
  String.raw`name\s*of\s*(?:the\s*)?(?:insured|policy\s*holder|proposer|member|nominee)`,
  String.raw`\bname${SEP}`, String.raw`\b(?:dob|date\s*of\s*birth)\b`, String.raw`\bage${SEP}`, String.raw`\bage\s*\d`, String.raw`\b(?:gender|sex)${SEP}`,
  String.raw`\b(?:mobile|phone|telephone)\b`, String.raw`contact\s*(?:no|number|details)`, String.raw`e-?\s?mail`,
  String.raw`\baddress${SEP}`, String.raw`\b(?:residential|postal|permanent|communication|mailing)\s*address`,
  String.raw`\bpremium\b`, String.raw`\b(?:pan|aadhaar|aadhar|abha|uhid)\b`,
];
const IDENTITY_LABEL = new RegExp(IDENTITY_LABELS.join('|'), 'iu');
export const holdsIdentityLabel = (...texts) => texts.some(text => typeof text === 'string' && IDENTITY_LABEL.test(text));
// What may remain in a clause that holds no label: e-mail addresses and runs of 6 or more digits (numbers, phones, dates).
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const DIGIT_RUN = /\d(?:[\s\-/]?\d){5,}/g;
const maskNumbers = text => text.replace(EMAIL, HIDDEN).replace(DIGIT_RUN, HIDDEN);

/**
 * The cached insurer pack pages of one FSS version (reference_cache, public data), or null when there is none, its signature does not verify or it
 * is another version's. Shared by the passages route and chat v1.
 */
export async function readInsurerPack({ referenceCache, versionId }) {
  const row = await referenceCache.get(packCacheKey('pages', versionId));
  const body = row?.body;
  if (!row || row.signature !== signatureFor(body) || body?.version?.versionId !== versionId || !Array.isArray(body.chunks)) return null;
  return body;
}

/**
 * Lines of a verified pack body that `match` accepts, with their page and page hash, skipping schedule-like lines and lines that hold an identity
 * label (the same fail-closed filters as own passages). The line is the raw cached text, so a quote cut from it is exact against the pack.
 */
export function insurerPackLines({ body, match, limit }) {
  const found = [];
  if (!(limit > 0)) return found;
  const shaOf = new Map();
  for (const document of Array.isArray(body.documents) ? body.documents : []) {
    // The pack cache names the page hash pageSha256; the FSS export cache names it contentSha256 (schemas.js parseExportPage).
    for (const page of Array.isArray(document.pages) ? document.pages : []) shaOf.set(`${document.documentId}|${page.pageNumber}`, page.pageSha256 ?? page.contentSha256);
  }
  for (const chunk of body.chunks) {
    if (typeof chunk?.text !== 'string' || !Number.isSafeInteger(chunk.pageNumber) || chunk.pageNumber < 1) continue;
    const pageSha256 = shaOf.get(`${chunk.documentId}|${chunk.pageNumber}`);
    if (typeof pageSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pageSha256)) continue;
    for (const line of chunk.text.split('\n')) {
      if (!match(line) || looksLikeSchedule('', line) || holdsIdentityLabel(line)) continue;
      found.push({ chunkId: String(chunk.id), documentId: String(chunk.documentId), page: chunk.pageNumber, pageSha256, line });
      if (found.length === limit) return found;
    }
  }
  return found;
}

const WINDOW_MAX = 300;
// A line that ends a sentence, an item or a heading line; the next line starts something new.
const LINE_END = /[.;:?!]\s*$/;
// A line that opens a new item (numbered, lettered or bulleted) is never the continuation of the line above it.
const ITEM_START = /^\s*(?:\d+(?:\.\d+)*[.)]\s|\(?[a-z]\)\s|\(?[ivx]+\)\s|[a-z]\.\s|[-*\u2022]\s)/i;

/**
 * Sentence windows of one hard-wrapped chunk text (G3): consecutive lines are joined while a line does not end a sentence and the next one continues
 * it (starts in lower case, or the line above is a full-width wrapped line), so a PDF line cut mid-sentence never stands alone. A window longer than
 * WINDOW_MAX is cut at a sentence end, else at a word. Pure. Returns [{ text, startLine }] in reading order.
 */
export function sentenceWindows(text, { max = WINDOW_MAX } = {}) {
  const lines = String(text ?? '').split('\n').map(line => line.trim()).filter(Boolean);
  const groups = [];
  for (const line of lines) {
    const last = groups[groups.length - 1];
    const continues = last && !LINE_END.test(last.text) && !ITEM_START.test(line) && (/^[a-z(]/.test(line) || last.lastLength >= 45);
    if (continues) { last.text = `${last.text} ${line}`; last.lastLength = line.length; } else groups.push({ text: line, startLine: groups.length, lastLength: line.length });
  }
  const out = [];
  for (const group of groups) {
    if (group.text.length <= max) { out.push({ text: group.text }); continue; }
    let rest = group.text;
    while (rest.length > max) {
      const cut = rest.slice(0, max);
      const ends = [...cut.matchAll(/[.;]\s+(?=[A-Z(])/g)];
      const at = ends.length ? ends[ends.length - 1].index + 1 : cut.lastIndexOf(' ');
      // No sentence end early enough: cut at the last space so a window never ends mid-word.
      const space = cut.lastIndexOf(' ');
      const end = at > max / 3 ? at : (space > max / 3 ? space : max);
      out.push({ text: rest.slice(0, end).trim() });
      rest = rest.slice(end).trim();
    }
    if (rest) out.push({ text: rest });
  }
  return out;
}

// Insurer wording (public pack text) uses "the policyholder" as a role in prose ("The policyholder may cancel ..."). That phrase is
// masked before the identity-label test only when a rule verb follows it and no value-shaped token (4+ digits, e-mail, non-Latin letters,
// honorific, all-caps run, capitalised name pair) sits within ROLE_NEAR characters; otherwise the line is dropped.
// Flags are `gu` with no `i` on purpose: with `iu`, \p{Lu} and \p{Ll} match both cases and the checks stop working.
const ROLE_MODAL = String.raw`(?:who|may|shall|can|cannot|must|will|should|would|could|needs?\s+to|wish(?:es)?\s+to|opts?|chooses?|requests?|fails?|desires?|ports?|cancels?|renews?|seeks?|gives?|submits?|notif(?:y|ies)|intimates?|pays?|receives?)\b`;
const ROLE_COPULA = String.raw`(?:(?:is|are)\s+(?:not\s+)?(?:required|entitled|liable|eligible|obliged|responsible|deemed|allowed|permitted|advised|free|bound)|(?:has|have)\s+(?:the\s+(?:right|option)|to))\b`;
const WORDING_ROLE = new RegExp(String.raw`(?<![Nn]ame\s*of\s*(?:the\s*)?)\b(?:[Tt]he|[Aa]n?|[Aa]ny|[Ee]ach|[Ee]very|[Ss]uch|[Tt]hat|[Tt]his|[Ss]aid)\s+[Pp]olicy\s*-?\s*[Hh]olders?\s+(?=(?:(?:also|then|only|not|first)\s+)?(?:${ROLE_MODAL}|${ROLE_COPULA}))`, 'gu');
// F3 / R29-1: ranked model-input windows only (scheduleRefs). The role may be the joint subject "the policy holder/insured person" or
// "the Insured Person / Policyholder" (slash, "or", "and" or "&"; either order), which insurer wording uses for who bears a co-payment. The whole
// joint phrase is masked, and its near-value test reads the whole line (not a 60-character window), so a value anywhere in the line keeps it
// dropped. A schedule row "Policy holder / Insured Person: <name>" has no rule verb after the pair and still blocks on the label.
const ROLE_HOLDER = String.raw`[Pp]olicy\s*-?\s*[Hh]olders?`;
const ROLE_INSURED = String.raw`[Ii]nsured\s+[Pp]ersons?`;
const ROLE_JOIN = String.raw`\s*(?:\/|&|\s(?:or|and)\s)\s*(?:[Tt]he\s+)?`;
const WORDING_ROLE_JOINT = new RegExp(String.raw`(?<![Nn]ame\s*of\s*(?:the\s*)?)\b(?:[Tt]he|[Aa]n?|[Aa]ny|[Ee]ach|[Ee]very|[Ss]uch|[Tt]hat|[Tt]his|[Ss]aid)\s+(?:${ROLE_HOLDER}${ROLE_JOIN}${ROLE_INSURED}|${ROLE_INSURED}${ROLE_JOIN}${ROLE_HOLDER})\s+(?=(?:(?:also|then|only|not|first)\s+)?(?:${ROLE_MODAL}|${ROLE_COPULA}))`, 'gu');
const ROLE_NEAR = 60;
const NEAR_DIGITS = /\d(?:[\s\-/.]?\d){3,}/u;
const NEAR_EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/u;
const NEAR_NON_LATIN = /(?=\p{L})\P{Script=Latin}/u;
const NEAR_HONORIFIC = /\b(?:Mr|Mrs|Ms|Miss|Dr|Shri|Smt|Sri|Kumari|Km)\b\.?\s/u;
const NEAR_ALL_CAPS = /\b\p{Lu}{3,}\b/gu;
const ROLE_ACRONYMS = new Set(['IRDAI', 'IRDA', 'TPA', 'AYUSH', 'PED', 'ICU', 'OPD', 'UIN', 'GST', 'KYC', 'NEFT', 'ECS', 'HIV', 'AIDS', 'CIN', 'OTP']);
const NEAR_NAME_PAIR = /\b(\p{Lu}\p{Ll}+)\s+(\p{Lu}\p{Ll}+)\b/gu;
const ROLE_DEFINED_TERMS = new Set(['The', 'A', 'An', 'Any', 'Each', 'This', 'That', 'Such', 'Policy', 'Policyholder', 'Policyholders', 'Company', 'Insurer',
  'Insured', 'Person', 'Persons', 'Sum', 'Period', 'Free', 'Look', 'Grace', 'Waiting', 'Cumulative', 'Bonus', 'Schedule', 'Pre', 'Existing', 'Disease',
  'Diseases', 'Hospital', 'Network', 'Day', 'Care', 'Proposal', 'Form', 'Section', 'Clause', 'Part', 'Benefit', 'Base', 'Cover', 'Renewal', 'Portability',
  'Migration', 'Authority', 'Grievance', 'Redressal', 'Officer', 'Ombudsman', 'Insurance', 'Regulations', 'Health', 'Plan', 'Rider', 'Add', 'On']);
// F3 (r29), every mode: a name written as the complement of the role ("The policyholder shall be Sunita.", "... is named Ravi", "is known as
// (Ravi)") is a value: one capitalised word that is not a defined-term word, after be/is/are/named/called/namely/viz./i.e. (optionally "named as",
// "known as", "referred to as", a colon, bracket or quote, and the/a/an/one), in the role's own clause, keeps the line dropped.
const ROLE_COMPLEMENT_NAME = /^[\s,]*(?:\p{L}+[\s,]+){0,3}?(?:be|is|are|being|named|called|namely|viz\.?|i\.e\.?)(?:[\s,]+(?:named\s+as|known\s+as|referred\s+to\s+as|called|namely|viz\.?|i\.e\.?))?[\s,:(\[“‘"']+(?:the\s+|a\s+|an\s+|one\s+)?(\p{Lu}[\p{L}'-]*)/u;
const complementName = after => { const hit = after.replace(/\b(viz|i\.e)\./gu, '$1 ').split(/[.;]/u)[0].match(ROLE_COMPLEMENT_NAME); return Boolean(hit) && !ROLE_DEFINED_TERMS.has(hit[1]) && !ROLE_ACRONYMS.has(hit[1]) && !/^(?:We|Us|Our|You|Your|I)$/u.test(hit[1]); };
const valueShapedNear = text => NEAR_DIGITS.test(text) || NEAR_EMAIL.test(text) || NEAR_NON_LATIN.test(text) || NEAR_HONORIFIC.test(text)
  || [...text.matchAll(NEAR_ALL_CAPS)].some(([word]) => !ROLE_ACRONYMS.has(word))
  || [...text.matchAll(NEAR_NAME_PAIR)].some(([, first, second]) => !ROLE_DEFINED_TERMS.has(first) || !ROLE_DEFINED_TERMS.has(second));
// W4d: insurer pack text (public product wording, reference_cache, written only by the FSS pull) uses "premium" and "Policy Period" as defined
// terms in rule prose. Bare "premium" is replaced by value-shaped premium labels, the role phrase "the Policyholder <verb>" is masked (W4c), and the
// schedule test drops "policy period" and the bare premium/sum-insured fallback. Own-PDF text keeps IDENTITY_LABELS and looksLikeSchedule unchanged.
const INSURER_LABELS = IDENTITY_LABELS
  .filter(source => source !== String.raw`\bpremium\b`)
  .concat([
    String.raw`policy\s*holder['’]?s?\s*(?:name|id|no|number|address|details|dob|age)\b`,
    String.raw`\bpremium${SEP}`,
    String.raw`\bpremium\b[^.;\n]{0,40}?(?:rs\.?|inr|₹)\s*\d`,
    String.raw`\bpremium\s*(?:amount|paid|payable)?\s*(?:of\s*)?\d`,
    String.raw`(?:total|annual|net|gross|base|instal?lment)\s+premium\s*(?:amount)?${SEP}`,
    String.raw`\bpremium\b[^.;\n]{0,80}?\d{1,3}(?:,\d{2,3})+`,
  ]);
if (INSURER_LABELS.length !== IDENTITY_LABELS.length + 5) throw new Error('INSURER_LABELS: bare premium label not removed');
const INSURER_LABEL = new RegExp(INSURER_LABELS.join('|'), 'iu');
const INSURER_SCHEDULE = /\b(?:policy schedule|schedule of benefits|insured member|policy number|date of (?:commencement|issue))\b/i;
/**
 * Insurer-tier block test: true drops the text. Only for insurer pack text (chat windows, digest lines whose source is the insurer pack). It must
 * never be used on own-document text, which keeps holdsIdentityLabel and looksLikeSchedule.
 */
// T3.10 (B): rule prose that only points at the Policy Schedule ("unless otherwise specified in the Policy Schedule", "as mentioned in the Policy
// Schedule") is not a schedule row. The reference is masked before the schedule test when a reference word leads it, no label colon or value follows
// it, and no digit run, e-mail, honorific or non-Latin text sits within ROLE_NEAR characters.
const SCHEDULE_REFERENCE = /\b(?:specified|mentioned|stated|shown|given|opted|chosen|selected|per|in|on|under|of|to|with)\s+(?:in\s+|on\s+|under\s+)?(?:the\s+|your\s+|this\s+)?policy\s+schedule\b(?!\s*(?:[:#]|no\.?\s*\d|number))/giu;
// A sum or date spelled in words right after the reference ("Rupees Five Lakh", "from first April") is a schedule value too: the digit test cannot see it.
const SCHEDULE_WORDED_VALUE = /\b(?:rupees?|rs|inr|lakhs?|lacs?|crores?|thousand|hundred|january|february|march|april|may|june|july|august|september|october|november|december|(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|(?:thir|four|fif|six|seven|eigh|nine)teenth|twentieth|thirtieth|twenty[-\s]?(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|thirty[-\s]?first))\b/iu;
const scheduleValueNear = text => NEAR_DIGITS.test(text) || NEAR_EMAIL.test(text) || NEAR_NON_LATIN.test(text) || NEAR_HONORIFIC.test(text);
export function maskScheduleReferences(line) {
  let valueNear = false;
  const masked = line.replace(SCHEDULE_REFERENCE, (phrase, offset) => {
    const after = line.slice(offset + phrase.length, offset + phrase.length + ROLE_NEAR);
    if (scheduleValueNear(`${line.slice(Math.max(0, offset - ROLE_NEAR), offset)} ${after}`) || SCHEDULE_WORDED_VALUE.test(after)) valueNear = true;
    return ' ';
  });
  return valueNear ? line : masked;
}
// F3 round 2, B7-fix (every mode, single and joint role): value shapes the near tests cannot see, checked fail-safe around a role phrase.
// Public insurer wording never needs any of them, so a hit keeps the window dropped:
//   - a decimal digit outside ASCII (full-width, Devanagari): NEAR_DIGITS reads ASCII only;
//   - five or more digit words in a row ("nine eight seven six five"): a spelled-out phone or ID;
//   - an e-mail written with "at" and "dot" ("sunita.devi at example dot com");
//   - an honorific in any case, glued or not ("Mr.Ravi", "adv. ravi", "mrs sunita");
//   - an address: a house, flat, lane, road ... word followed by a number, or "live(s)/residing at";
//   - a contact verb followed by one capitalised word that is not a defined term ("may contact Anita");
//   - a capitalised word and a comma right before the role, unless it is a sentence connective ("Sunita, the policyholder ...");
//   - after "shall be / is / named / called", a first word outside a closed list of public complement words ("shall be ravi kumar").
const NON_ASCII_DIGIT = /(?![0-9])\p{Nd}/u;
const DIGIT_WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|double|triple)';
const SPELLED_DIGITS = new RegExp(String.raw`\b(?:${DIGIT_WORD}[\s,-]+){4,}${DIGIT_WORD}\b`, 'iu');
const WORDED_EMAIL = /[\p{L}\p{N}._%+-]+\s*[([]?\s*(?:at|@)\s*[)\]]?\s+[\p{L}\p{N}-]+\s*[([]?\s*(?:dot|\.)\s*[)\]]?\s*(?:com|in|org|net|co|edu|gov|info|biz)\b/iu;
const ANY_HONORIFIC = /(?<!\p{L})(?:(?:mr|mrs|ms|miss|mx|dr|shri|sri|smt|kumari|km|adv|prof|capt|col|late)\.\s*\p{L}|(?:mr|mrs|ms|miss|shri|sri|smt|kumari)\s+\p{L})/iu;
const ADDRESS_NUMBER = /\b(?:house|flat|lane|road|street|plot|door|sector|block|floor|apartment|apt|tower|wing|ward|gali|nagar|colony|village)\s*(?:no\.?|#|number)?\s*\d/iu;
const LIVES_AT = /\b(?:live|lives|living|reside|resides|residing|stays?|staying)\s+at\b/iu;
const CONTACT_NAME = /\b(?:contact|call|meet|approach|ask|e-?mail|write\s+to|speak\s+to|reach|visit)\s+(\p{Lu}\p{Ll}+)\b/gu;
const CONNECTIVES = new Set(['However', 'Further', 'Furthermore', 'Accordingly', 'Thereafter', 'Therefore', 'Hence', 'Also', 'Additionally', 'Moreover',
  'Thus', 'Otherwise', 'Provided', 'Notwithstanding', 'Similarly', 'Alternatively', 'Subsequently', 'Meanwhile', 'Again', 'Finally', 'Firstly', 'Secondly',
  'Thirdly', 'Lastly', 'Here', 'Now', 'Then', 'Instead', 'Consequently', 'Nevertheless', 'Nonetheless', 'Likewise', 'Where', 'Whereas', 'If', 'When',
  'Unless', 'Upon', 'Once', 'After', 'Before', 'In', 'On', 'For', 'Thereupon', 'Simultaneously', 'Particularly', 'Specifically', 'Generally', 'Note',
  'Please', 'Yes', 'No', 'Example', 'Illustration', 'Explanation']);
const APPOSITIVE_NAME = /(?:^|[.;:!?]\s*|\n)\s*(\p{Lu}\p{Ll}+)\s*,\s*$/u;
const COPULA_AFTER = /^\s*(?:(?:shall|will|may|must|should|would|can|could)\s+(?:not\s+)?(?:\p{Ll}+\s+){0,4}?)?(?:be|is|are|was|were|being|named|called|known\s+as|referred\s+to\s+as|means?|remains?|becomes?)\b[\s,:;(\[“‘"'​-]*([^\s,.;:)\]]+)(?:\s+([^\s,.;:)\]]+))?/u;
// "one" is public only before "of" or a unit or a role word ("shall be one of the members", "one year"); "shall be one sunita devi" is a name.
const PARTICIPLE_NEXT = /^(?:of|in|on|at|by|to|for|from|with|within|before|after|during|upon|until|till|only|as|if|and|or|under|without|prior|immediately|thereafter|per|via|subject|unless|when|where|once|forthwith|also|again|not|accordingly|automatically)$/u;
const POLICY_NOUNS = new Set(['renewal', 'renewals', 'claim', 'claims', 'cover', 'coverage', 'benefit', 'benefits', 'premium', 'premiums', 'treatment',
  'admission', 'payment', 'payments', 'access', 'continuity', 'portability', 'migration', 'refund', 'refunds', 'discount', 'discounts', 'bonus',
  'reimbursement', 'cashless', 'hospitalisation', 'hospitalization', 'entry', 'enrolment', 'enrollment', 'this', 'that', 'these', 'those', 'all',
  'each', 'every', 'cancellation', 'notice', 'intimation', 'compensation', 'interest', 'opportunity', 'option', 'options', 'policy', 'insurance']);
const AFTER_ONE = /^(?:of|or|year|years|month|months|day|days|time|single|policy|claim|person|member|insured)$/u;
const PUBLIC_COMPLEMENT = new Set(['the', 'a', 'an', 'entitled', 'required', 'liable', 'eligible', 'responsible', 'deemed', 'allowed', 'permitted', 'advised',
  'free', 'bound', 'obliged', 'able', 'unable', 'given', 'paid', 'issued', 'covered', 'informed', 'notified', 'subject', 'solely', 'jointly', 'treated',
  'considered', 'construed', 'any', 'such', 'made', 'in', 'at', 'of', 'to', 'for', 'under', 'within', 'by', 'on', 'not', 'no', 'also', 'only',
  'reimbursed', 'indemnified', 'charged', 'refunded', 'provided', 'sent', 'intimated', 'offered', 'asked', 'requested', 'aware', 'insured', 'available',
  'applicable', 'payable', 'effective', 'valid', 'borne', 'accountable', 'fully', 'either', 'both', 'his', 'her', 'their', 'its', 'our', 'your', 'as',
  'more', 'less', 'below', 'above', 'over', 'present', 'admitted', 'hospitalised', 'hospitalized', 'discharged', 'satisfied', 'cancelled', 'canceled',
  'renewed', 'continued', 'ported', 'migrated', 'waived', 'levied', 'done', 'accepted', 'rejected', 'settled', 'processed', 'assumed', 'presumed',
  'one', 'same', 'different', 'person', 'persons', 'policyholder', 'policyholders', 'proposer', 'member', 'members', 'insurer', 'company', 'we', 'you',
  'covered', 'disqualified', 'barred', 'dealt', 'governed', 'held', 'kept', 'liable', 'notified', 'charged', 'penalised', 'penalized', 'sole', 'final',
  'binding', 'conclusive', 'communicated', 'submitted', 'furnished', 'produced', 'obtained', 'collected', 'retained', 'returned', 'forfeited', 'void',
  'null', 'invalid', 'treated', 'counted', 'calculated', 'computed', 'determined', 'decided', 'applied', 'added', 'deducted', 'restricted', 'limited',
  'capped', 'excluded', 'included', 'considered', 'required', 'mandatory', 'necessary', 'necessarily', 'him', 'them', 'he', 'she', 'they', 'it',
  'enrolled', 'registered', 'resident', 'residing', 'domiciled', 'based', 'aged', 'above', 'between', 'up', 'upto', 'less', 'minimum', 'maximum']);
const personShapedNear = text => NON_ASCII_DIGIT.test(text) || SPELLED_DIGITS.test(text) || WORDED_EMAIL.test(text) || ANY_HONORIFIC.test(text)
  || ADDRESS_NUMBER.test(text) || LIVES_AT.test(text)
  || [...text.matchAll(CONTACT_NAME)].some(([, word]) => !ROLE_DEFINED_TERMS.has(word) && !LONE_EXEMPT.test(word));
const appositiveName = before => { const hit = before.match(APPOSITIVE_NAME); return Boolean(hit) && !ROLE_DEFINED_TERMS.has(hit[1]) && !CONNECTIVES.has(hit[1]); };
const offListComplement = after => {
  const hit = after.split(/[.;]\s/u)[0].match(COPULA_AFTER);
  if (!hit) return false;
  const first = hit[1].toLowerCase().replace(/\d+$/u, '');
  const next = (hit[2] ?? '').toLowerCase();
  if (first === 'one') return !AFTER_ONE.test(next);
  if (PUBLIC_COMPLEMENT.has(first)) return false;
  // A participle ("changed", "notified", "taken") is public when a function word, a number or the end follows it; a name pair
  // that happens to end in -ed or -en ("javed khan", "naveen kumar") is still blocked.
  // Only a lowercase token counts (a capitalised word after a copula is name-shaped), and never -een/-eed, the endings of names such as naveen,
  // praveen, saeed and hameed; public wording reads "been" or "agreed" only before words the lists already hold.
  if (/^\p{Ll}/u.test(hit[1]) && /^\p{Ll}{3,}(?:ed|en)$/u.test(first) && !/e(?:en|ed)$/u.test(first) && (!next || /^\d/u.test(next) || /\d$/u.test(hit[1]) || PARTICIPLE_NEXT.test(next) || PUBLIC_COMPLEMENT.has(next) || POLICY_NOUNS.has(next))) return false;
  return true;
};
// scheduleRefs: true only for the ranked model-input windows (insurer-wording-service.js ranked mode); every other caller keeps the old test.
// Capitalised words that open a clause or name the country, never a person name (B7-fix person-shape tests).
const LONE_EXEMPT = /^(?:We|Us|Our|You|Your|I|If|In|For|Where|When|Any|All|No|Indian|India)$/u;
// F3 (r29), joint role only: "<joint role> shall be javed (of example nagar)." - the first lower-case word of a be/is/are complement is read as a
// possible name unless it is one of the rule or function words insurer wording uses there (closed list). Fail-safe: an unknown word keeps the line
// dropped. On the 21 G3 packs no real joint-role line has an unknown word there.
const JOINT_RULE_COMPLEMENT = new Set(['held', 'liable', 'responsible', 'eligible', 'entitled', 'required', 'deemed', 'bound', 'informed', 'notified',
  'covered', 'payable', 'borne', 'admissible', 'excluded', 'applicable', 'allowed', 'permitted', 'obliged', 'advised', 'insured', 'reimbursed', 'paid',
  'refunded', 'charged', 'cancelled', 'renewed', 'void', 'valid', 'final', 'binding', 'considered', 'treated', 'intimated',
  // function words and plain rule words that open a complement phrase ("shall be a part of", "is subject to", "shall be in writing")
  'a', 'an', 'the', 'any', 'no', 'not', 'in', 'at', 'on', 'as', 'to', 'by', 'under', 'within', 'subject', 'part', 'one', 'made', 'given', 'sent',
  'submitted', 'able', 'due', 'free', 'limited', 'restricted', 'available', 'necessary', 'mandatory', 'also', 'only', 'then', 'first']);
const JOINT_LONE_COMPLEMENT = /^\s*(?:(?:shall|will|may|must|should|would|can|cannot)\s+(?:not\s+)?be|(?:is|are)(?:\s+not)?)\s+(\p{Ll}[\p{L}'-]*)/u;
const jointLoneComplement = after => { const hit = after.match(JOINT_LONE_COMPLEMENT); return Boolean(hit) && !JOINT_RULE_COMPLEMENT.has(hit[1]); };
export function insurerWindowBlocked(line, { scheduleRefs = false } = {}) {
  if (INSURER_SCHEDULE.test(scheduleRefs ? maskScheduleReferences(line) : line)) return true;
  let valueNear = false;
  // A role phrase is replaced by NUL characters of the same length (offsets of a later pass stay valid) and collapsed to one space before the
  // label test, so the capped label gaps (premium ... Rs N) read exactly as before.
  const maskRole = (text, role, joint = false) => text.replace(role, (phrase, offset) => {
    const span = joint ? Infinity : ROLE_NEAR;
    const around = `${line.slice(Math.max(0, offset - span), offset)} ${line.slice(offset + phrase.length, offset + phrase.length + span)}`;
    if (valueShapedNear(around) || complementName(line.slice(offset + phrase.length, offset + phrase.length + ROLE_NEAR))) valueNear = true;
    if (joint && jointLoneComplement(line.slice(offset + phrase.length, offset + phrase.length + ROLE_NEAR))) valueNear = true;
    // B7-fix: the person-shape tests read the same window as the near tests (the whole line for the joint role).
    if (personShapedNear(around) || appositiveName(line.slice(Math.max(0, offset - ROLE_NEAR), offset))
      || offListComplement(line.slice(offset + phrase.length, offset + phrase.length + ROLE_NEAR))) valueNear = true;
    return '\u0000'.repeat(phrase.length);
  });
  const masked = maskRole(scheduleRefs ? maskRole(line, WORDING_ROLE_JOINT, true) : line, WORDING_ROLE);
  return valueNear || INSURER_LABEL.test(masked.replace(/\u0000+/g, ' '));
}

/**
 * Like insurerPackLines but over sentence windows instead of raw lines: for chat v1, where a cut-off PDF line is no answer. The
 * window is the evidence text a quote is cut from, so a quote of it is exact. The passages route keeps using insurerPackLines.
 */
export function insurerPackWindows({ body, match, limit, carry = null, scheduleRefs = false }) {
  const found = [];
  if (!(limit > 0)) return found;
  const shaOf = new Map();
  for (const document of Array.isArray(body.documents) ? body.documents : []) {
    // The pack cache names the page hash pageSha256; the FSS export cache names it contentSha256 (schemas.js parseExportPage).
    for (const page of Array.isArray(document.pages) ? document.pages : []) shaOf.set(`${document.documentId}|${page.pageNumber}`, page.pageSha256 ?? page.contentSha256);
  }
  // The pack chunker cuts every ~1200 characters, often mid-sentence, so the subject term lands in one window and the rule in the next. Consecutive
  // chunks of the same document and page are therefore windowed as one text. Never across pages: the page citation and page hash must stay exact.
  // The group keeps the first chunk's id; nothing re-reads a chunk by id, and the quote is checked against the window text.
  const groups = [];
  for (const chunk of body.chunks) {
    if (typeof chunk?.text !== 'string' || !Number.isSafeInteger(chunk.pageNumber) || chunk.pageNumber < 1) continue;
    const last = groups[groups.length - 1];
    if (last && last.documentId === chunk.documentId && last.pageNumber === chunk.pageNumber) last.text += `\n${chunk.text}`;
    else groups.push({ id: chunk.id, documentId: chunk.documentId, pageNumber: chunk.pageNumber, text: chunk.text });
  }
  for (const chunk of groups) {
    const pageSha256 = shaOf.get(`${chunk.documentId}|${chunk.pageNumber}`);
    if (typeof pageSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(pageSha256)) continue;
    // T9: a window the caller marks as carry (a heading-only line) is joined to the next window of the same page, never returned alone; one left at
    // the page end is dropped. The joined text is what match and the block test see.
    let pending = null;
    for (const { text: raw } of sentenceWindows(chunk.text)) {
      if (carry?.(raw)) { pending = pending ? `${pending} ${raw}` : raw; continue; }
      const line = pending ? `${pending} ${raw}` : raw;
      const carried = pending;
      pending = null;
      if (!match(line) || insurerWindowBlocked(line, { scheduleRefs })) continue;
      found.push({ chunkId: String(chunk.id), documentId: String(chunk.documentId), page: chunk.pageNumber, pageSha256, line, ...(carried ? { carried } : {}) });
      if (found.length === limit) return found;
    }
  }
  return found;
}

// Up to MAX_SNIPPET_LENGTH characters of `text` centred on the first query word, cut at word boundaries.
function snippetAround(text, query) {
  const flat = squash(text);
  if (flat.length <= MAX_SNIPPET_LENGTH) return flat;
  const lower = flat.toLowerCase();
  const words = String(query).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const at = Math.max(0, Math.min(...words.map(word => lower.indexOf(word)).filter(index => index >= 0), flat.length));
  let start = Math.max(0, Math.min(at - Math.floor(MAX_SNIPPET_LENGTH / 2), flat.length - MAX_SNIPPET_LENGTH));
  let end = start + MAX_SNIPPET_LENGTH;
  if (start > 0) { const space = flat.indexOf(' ', start); start = space < 0 || space >= end ? start : space + 1; }
  if (end < flat.length) { const space = flat.lastIndexOf(' ', end); end = space > start ? space : end; }
  return flat.slice(start, end).trim();
}

function coded(code, message, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }

// Same shape as policy structuring's document grant: an active grant of the adult whose scope names this exact
// document for question-time Gemini use. A structuring grant (`insurance_document`) does not authorise questions.
export function questionGrantCheck({ consents, grantId, subjectAdultId, documentId, householdId }) {
  const scope = { resourceType: QUESTION_CONSENT_SCOPE.resourceType, action: QUESTION_CONSENT_SCOPE.action, dataCategory: QUESTION_CONSENT_SCOPE.dataCategory, recipient: QUESTION_CONSENT_SCOPE.recipient };
  return async () => {
    await consents.requireActive(grantId, { subjectAdultId, resourceId: documentId, ...scope });
    const grant = await consents.get(grantId);
    const named = grant?.household_id === householdId && grant.scopes.some(entry => entry.resource_type === scope.resourceType
      && entry.resource_id === documentId && entry.action === scope.action && entry.data_category === scope.dataCategory && entry.recipient === scope.recipient);
    if (!named) throw coded('CONSENT_SCOPE_REQUIRED', 'A document-specific question grant is required.', 403);
  };
}

const documentNames = pages => {
  try {
    const fields = extractFields(pages, FIELD_NAMES);
    return [fields.policyholder_name?.value, ...[fields.insured_members?.value].flat()]
      .filter(value => typeof value === 'string' && /\p{L}/u.test(value) && value.length <= 200)
      .map(value => ({ kind: 'NAME', value }));
  } catch { return []; }
};

const CLAIM_LEASE_MS = 120_000;

export function createPolicyEvidenceService({ services, loadKnownIdentifiers, createModelCall, env = process.env, claimLeaseMs = CLAIM_LEASE_MS } = {}) {
  if (!Number.isInteger(claimLeaseMs) || claimLeaseMs < 30 || claimLeaseMs > 3_600_000) throw new TypeError('claimLeaseMs must be 30 to 3600000.');
  // The request digest covers the raw question, so it is keyed: an unsalted hash would let anyone holding the database
  // confirm a guessed question. The key is derived from the server's document key; without one (development) it is
  // random per process, so a replay after a restart is a new request rather than a match.
  const configuredKey = env.DOCUMENT_ENCRYPTION_KEY_BASE64 ? Buffer.from(env.DOCUMENT_ENCRYPTION_KEY_BASE64, 'base64') : null;
  if (configuredKey && configuredKey.length < 32) throw coded('POLICY_EVIDENCE_CONFIG_INVALID', 'The document encryption key must decode to at least 32 bytes.', 500);
  const digestKey = createHmac('sha256', configuredKey ?? randomBytes(32)).update('policy-answer-request-digest-v1').digest();
  if (!services?.clauses || typeof loadKnownIdentifiers !== 'function' || typeof createModelCall !== 'function') {
    throw new TypeError('services, loadKnownIdentifiers and createModelCall are required.');
  }
  let inFlight = 0;
  // The per-process set is the fast path and the only guard when EVIDENCE_CLAIM_BACKEND=memory (tests, one machine). By
  // default the claim is also an expiring database lease shared by every machine (migration 032).
  const claims = new Set();
  const sharedClaims = env.EVIDENCE_CLAIM_BACKEND === 'memory' ? null
    : (typeof services.runtimeLimits?.acquireClaim === 'function' ? services.runtimeLimits : null);

  // Clauses are derived deterministically on first use; a document without complete stored blocks is skipped.
  async function ensureClauses({ householdId, caseId, documentId }) {
    const stored = await services.ocr.getDocumentBlockPages({ documentId, householdId });
    if (!stored.complete) return null;
    if (!(await services.clauses.clauseDocumentIds({ householdId, caseId })).includes(documentId)) {
      const { clauses } = buildClauses(stored, { documentId, sourceVersion: stored.sourceVersion });
      if (clauses.length) await services.clauses.saveClauses({ householdId, caseId, documentId, clauses });
    }
    return stored;
  }

  const validVersion = version => Number.isSafeInteger(version) && version > 0;
  const versionInvalid = () => coded('POLICY_EVIDENCE_VERSION_INVALID', 'A document version could not be determined.', 409);

  // An older version is never read as the current policy. Versions are household-wide: a newer version uploaded to
  // another case still supersedes. An unreadable version fails closed rather than letting comparison order decide.
  async function currentVersionCheck(householdId, documents) {
    const logical = documents.filter(document => document.logicalDocumentId != null);
    if (logical.some(document => !validVersion(document.version))) throw versionInvalid();
    const latest = logical.length ? await services.documents.latestActiveVersions(householdId, logical.map(document => document.logicalDocumentId)) : new Map();
    if ([...latest.values()].some(version => !validVersion(version))) throw versionInvalid();
    return document => {
      if (document.logicalDocumentId == null) return true;
      if (!latest.has(document.logicalDocumentId)) throw versionInvalid();
      return document.version >= latest.get(document.logicalDocumentId);
    };
  }

  function namedDocuments(documentIds) {
    if (documentIds === undefined || documentIds === null) return null;
    if (!Array.isArray(documentIds) || documentIds.length < 1 || documentIds.length > MAX_DOCUMENTS
      || !documentIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256) || new Set(documentIds).size !== documentIds.length) {
      throw coded('VALIDATION_ERROR', `documentIds must be 1 to ${MAX_DOCUMENTS} unique document ids.`, 400);
    }
    return [...documentIds].sort();
  }

  // A stored answer is served only while the question grant still covers every document it read (consent expiry
  // blocks it; revocation has already erased it). An answer without recorded access is never served.
  async function requireAnswerAccess({ householdId, stored }) {
    const access = stored.access;
    if (!access?.consentGrantId || !access.subjectAdultId || !Array.isArray(access.documentIds) || !access.documentIds.length) {
      throw coded('CONSENT_REQUIRED', 'Active consent for this answer could not be confirmed.', 403);
    }
    for (const documentId of access.documentIds) {
      await questionGrantCheck({ consents: services.consents, grantId: access.consentGrantId, subjectAdultId: access.subjectAdultId, documentId, householdId })();
    }
    return access;
  }

  // Current while every document it read is still active, in the case and household, and the latest version.
  async function answerIsCurrent({ householdId, caseId, access }) {
    const documents = [];
    for (const id of access.documentIds) documents.push(await services.documents.getDocument(id));
    if (documents.some(document => !document || document.householdId !== householdId || document.caseId !== caseId || document.lifecycleState !== 'active')) return false;
    const isCurrent = await currentVersionCheck(householdId, documents);
    return documents.every(isCurrent);
  }

  // `pipelineCurrent` is false for an answer stored by an earlier pipeline: it is served as stored, never re-bucketed.
  const publicAnswer = ({ access: _access, ...stored }) => ({ ...stored, pipelineCurrent: stored.answer?.pipelineVersion === INVESTIGATION_VERSION });

  async function askOnce({ caseRecord, subjectAdultId, question, consentGrantId, idempotencyKey, documentIds: requestedDocumentIds }) {
    if (!evidenceEnabled(env)) throw coded('EVIDENCE_DISABLED', 'Policy questions are disabled.', 503);
    const { id: caseId, household_id: householdId } = caseRecord;
    if (typeof question !== 'string' || !question.trim() || question.length > 2000) throw coded('VALIDATION_ERROR', 'question is required.', 400);
    if (typeof consentGrantId !== 'string' || !consentGrantId) throw coded('VALIDATION_ERROR', 'consentGrantId is required.', 400);
    const named = namedDocuments(requestedDocumentIds);
    const requestDigest = createHmac('sha256', digestKey).update(JSON.stringify([caseId, question.trim(), consentGrantId, named])).digest('hex');
    // A replay does no paid work, but it is served only while consent is active and the evidence is still current.
    const replay = await services.clauses.findAnswerByKey({ householdId, caseId, idempotencyKey, requestDigest });
    if (replay) {
      const access = await requireAnswerAccess({ householdId, stored: replay });
      if (!(await answerIsCurrent({ householdId, caseId, access }))) {
        throw coded('POLICY_EVIDENCE_ANSWER_STALE', 'The documents behind this answer have changed. Ask again with a new idempotency key.', 409);
      }
      return publicAnswer(replay);
    }
    if (inFlight >= MAX_IN_FLIGHT) throw coded('EVIDENCE_BUSY', 'Too many questions are in progress.', 503);

    // A truncated list could hide a document, so an over-long case fails closed.
    const listed = await services.documents.listForCase(caseId, householdId, MAX_CASE_DOCUMENTS + 1);
    if (listed.length > MAX_CASE_DOCUMENTS) throw coded('POLICY_EVIDENCE_CASE_TOO_LARGE', 'The case has too many documents to question.', 409);
    const active = listed.filter(document => document.lifecycleState === 'active');
    const excluded = new Map();
    const exclude = (reason, count = 1) => excluded.set(reason, (excluded.get(reason) ?? 0) + count);
    let pool = active;
    if (named) {
      // Named documents are the requester's assertion that they belong to one policy. Each one must be an active
      // document of this case, granted and current; otherwise the whole request fails.
      const byId = new Map(active.map(document => [document.id, document]));
      if (named.some(id => !byId.has(id))) throw coded('POLICY_EVIDENCE_NOT_FOUND', 'The requested policy evidence was not found.', 404);
      pool = named.map(id => byId.get(id));
      // Granted, current documents the request left out are counted, so the answer says they were not read.
      const others = active.filter(document => !named.includes(document.id));
      const othersCurrent = await currentVersionCheck(householdId, others);
      for (const document of others) {
        try { await questionGrantCheck({ consents: services.consents, grantId: consentGrantId, subjectAdultId, documentId: document.id, householdId })(); } catch (error) {
          if (!/^CONSENT_/.test(String(error?.code))) throw error;
          continue;
        }
        if (othersCurrent(document)) exclude('not_named');
      }
    }
    const isCurrent = await currentVersionCheck(householdId, pool);
    const checks = new Map();
    for (const document of pool) {
      const check = questionGrantCheck({ consents: services.consents, grantId: consentGrantId, subjectAdultId, documentId: document.id, householdId });
      try { await check(); } catch (error) {
        if (!/^CONSENT_/.test(String(error?.code))) throw error;
        if (named) throw coded('CONSENT_SCOPE_REQUIRED', 'A document-specific question grant is required for every named document.', 403);
        continue;
      }
      if (isCurrent(document)) { checks.set(document.id, check); continue; }
      if (named) throw coded('POLICY_EVIDENCE_SUPERSEDED', 'A newer version of a named document exists.', 409);
      exclude('superseded_version');
    }
    if (!checks.size && excluded.has('superseded_version')) {
      throw coded('POLICY_EVIDENCE_SUPERSEDED', 'A newer version of this document exists. A question grant for the current version is required.', 409);
    }
    if (!checks.size) throw coded('CONSENT_SCOPE_REQUIRED', 'A document-specific question grant is required.', 403);
    // Which policy a document belongs to is not established, so several documents are read
    // together only when the request names them; the association is then recorded as asserted, not verified.
    if (!named && checks.size > 1) {
      throw coded('POLICY_EVIDENCE_DOCUMENTS_REQUIRED', 'Several current documents are authorised. Name the documents of one policy in documentIds.', 409);
    }
    // Every authorised document that is not read is counted and reported, never silently omitted.
    const authorised = checks.size + (excluded.get('superseded_version') ?? 0) + (excluded.get('not_named') ?? 0);

    const documentIds = [];
    const names = [];
    for (const documentId of checks.keys()) {
      let stored;
      try { stored = await ensureClauses({ householdId, caseId, documentId }); } catch (error) {
        if (Object.hasOwn(SKIP_REASONS, String(error?.code))) { exclude(SKIP_REASONS[error.code]); continue; }
        throw error;
      }
      if (!stored) { exclude('ocr_incomplete'); continue; }
      documentIds.push(documentId);
      names.push(...documentNames(stored.pages.map(({ page, blocks }) => ({ page, blocks }))));
    }
    if (!documentIds.length) throw coded('POLICY_EVIDENCE_UNAVAILABLE', 'No stored policy text is available for this case. Process the document first.', 409);

    const consentCheck = async () => { for (const documentId of documentIds) await checks.get(documentId)(); };
    const clauses = await services.clauses.listClauses({ householdId, caseId, documentIds });
    const withClauses = new Set(clauses.map(clause => clause.documentId));
    const empty = documentIds.filter(documentId => !withClauses.has(documentId)).length;
    if (empty) exclude('no_clauses', empty);
    const knownIdentifiers = [...(await loadKnownIdentifiers(caseId)), ...names].slice(0, MAX_KNOWN_IDENTIFIERS);
    const call = createModelCall({ consentCheck, onCall: () => {} });
    inFlight += 1;
    let result;
    try {
      result = await investigate({
        question, clauses, knownIdentifiers, call, consentCheck,
        documentScope: { authorised, excluded: [...excluded].map(([reason, count]) => ({ reason, count })) },
        // investigate() awaits each search (household, case and document scoped) before ranking its hits.
        search: ({ query, kinds, limit }) => services.clauses.searchClauses({ householdId, caseId, documentIds, query, kinds, limit }),
      });
    } finally { inFlight -= 1; }
    const access = { consentGrantId, subjectAdultId, documentIds };
    const answer = named && named.length > 1 ? { ...result.answer, documentAssociation: { basis: 'requester_named', verified: false } } : result.answer;
    return publicAnswer(await services.clauses.saveAnswer({
      householdId, caseId, requestedByAdultId: subjectAdultId, idempotencyKey, requestDigest, question: result.answer.question,
      answer, access,
      // Consent and currency are both re-checked immediately before the answer is written: a newer version that
      // arrived during the model call means this answer is not stored or returned as current.
      consentCheck: async () => {
        await consentCheck();
        if (!(await answerIsCurrent({ householdId, caseId, access }))) {
          throw coded('POLICY_EVIDENCE_ANSWER_STALE', 'The documents changed while the question was answered. Ask again with a new idempotency key.', 409);
        }
      },
    }));
  }

  /**
   * The documents of a case whose stored text may be shown to its owner right now, with the reason for every one that
   * may not. Shared by readFacts and searchPassages so the consent gate exists once. A document is readable only if it
   * is active, current, and every succeeded sarvam job whose stored pages would be returned still holds a current exact
   * reading grant, re-checked here on every call (never trusted from the job row). No model call, nothing stored.
   */
  async function readableDocuments({ caseRecord }) {
    const { id: caseId, household_id: householdId } = caseRecord;
    const listed = await services.documents.listForCase(caseId, householdId, MAX_CASE_DOCUMENTS + 1);
    if (listed.length > MAX_CASE_DOCUMENTS) throw coded('POLICY_EVIDENCE_CASE_TOO_LARGE', 'The case has too many documents to read.', 409);
    const active = listed.filter(document => document.lifecycleState === 'active');
    const isCurrent = await currentVersionCheck(householdId, active);
    const knownIdentifiers = active.length ? await loadKnownIdentifiers(caseId) : [];
    const readable = [];
    const excluded = [];
    const now = Date.now();
    for (const document of active) {
      // The per-document consent rule lives in readable-document.js so the owner PDF view applies the identical gate.
      const state = await documentReadState({ document, ocr: services.ocr, consents: services.consents, isCurrent, now, householdId });
      if (state.reason) excluded.push({ documentId: document.id, reason: state.reason });
      else readable.push({ document, stored: state.stored });
    }
    return { readable, excluded, knownIdentifiers };
  }

  /**
   * Passages from the insurer's own wording for the versions the case's holdings are linked to (holding_fss_links), read only from
   * reference_cache rows keyed by exactly that version. Public data: no consent check, but the same fail-closed filters and masking
   * as own passages. No link, no cache row, a bad signature or a version mismatch gives nothing (never an error).
   */
  async function insurerPassagesFor({ caseRecord, query, limit }) {
    const { id: caseId, household_id: householdId } = caseRecord;
    if (!services.fssHandoffs || !services.referenceCache || !services.holdingPipelineRepository) return [];
    const listed = await services.documents.listForCase(caseId, householdId, MAX_CASE_DOCUMENTS + 1);
    if (listed.length > MAX_CASE_DOCUMENTS) return [];
    const versionIds = [];
    for (const document of listed.filter(item => item.lifecycleState === 'active')) {
      for (const holdingId of await services.holdingPipelineRepository.holdingsOfDocument({ householdId, documentId: document.id })) {
        const link = await services.fssHandoffs.linkFor(holdingId);
        if (link && link.householdId === householdId && link.versionId && !versionIds.includes(link.versionId)) versionIds.push(link.versionId);
        if (versionIds.length >= MAX_INSURER_VERSIONS) break;
      }
    }
    const words = [...new Set(String(query).normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
    const found = [];
    if (words.length === 0) return found;
    for (const versionId of versionIds) {
      const body = await readInsurerPack({ referenceCache: services.referenceCache, versionId });
      if (!body) continue;
      for (const hit of insurerPackLines({ body, match: line => words.every(word => line.toLowerCase().includes(word)), limit: limit - found.length })) {
        found.push({
          chunkId: hit.chunkId, versionId, documentId: hit.documentId, page: hit.page, pageSha256: hit.pageSha256,
          source: INSURER_PASSAGE_SOURCE, label: INSURER_PASSAGE_LABEL, snippet: snippetAround(maskNumbers(hit.line), query),
        });
      }
      if (found.length === limit) return found;
    }
    return found;
  }

  return Object.freeze({
    // One question per idempotency key runs at a time. A stored answer is written only after the paid model call, so a
    // duplicate that arrives meanwhile would miss the replay and bill the model twice. The claim is a database lease with
    // an expiry (shared by all machines) plus the per-process set; the in-flight cap below stays per process on purpose.
    async ask(input) {
      const { caseRecord, idempotencyKey } = input;
      if (typeof idempotencyKey !== 'string' || !idempotencyKey || !caseRecord) return askOnce(input);
      const claim = JSON.stringify([caseRecord.household_id, caseRecord.id, idempotencyKey]);
      const busy = () => coded('IDEMPOTENCY_IN_PROGRESS', 'This question is already being answered. Retry with the same idempotency key shortly.', 409);
      if (claims.has(claim)) throw busy();
      claims.add(claim);
      let lease = null;
      try {
        if (sharedClaims) {
          // A plain digest, not digestKey's HMAC: that key is random per process in development, and every machine must
          // derive the same hash. The idempotency key is client text and is never stored; the row lives one lease term.
          lease = { claimHash: createHash('sha256').update('evidence-claim-v1\0').update(claim).digest('hex'), owner: randomBytes(24).toString('hex'), leaseMs: claimLeaseMs };
          if (!(await sharedClaims.acquireClaim(lease))) { lease = null; throw busy(); }
          // Renew while working; a crashed process stops renewing and the lease expires. A failed renewal is ignored: the
          // worst case is a duplicate paid call after expiry, and the answer write is idempotent on the key.
          lease.timer = setInterval(() => { sharedClaims.renewClaim(lease).catch(() => {}); }, Math.max(10, Math.floor(claimLeaseMs / 3)));
          lease.timer.unref?.();
        }
        return await askOnce(input);
      } finally {
        if (lease) {
          clearInterval(lease.timer);
          await sharedClaims.releaseClaim(lease).catch(() => {});
        }
        claims.delete(claim);
      }
    },

    /**
     * A stored answer for the decision catalogue: same consent re-check as `get`, and only while every document it read
     * is still active and current. No model call, no write.
     */
    async readForCatalogue({ caseRecord, answerId }) {
      if (!evidenceEnabled(env)) throw coded('EVIDENCE_DISABLED', 'Policy questions are disabled.', 503);
      const householdId = caseRecord.household_id;
      const stored = await services.clauses.getAnswer({ householdId, caseId: caseRecord.id, answerId });
      const access = await requireAnswerAccess({ householdId, stored });
      if (!(await answerIsCurrent({ householdId, caseId: caseRecord.id, access }))) {
        throw coded('POLICY_EVIDENCE_ANSWER_STALE', 'The documents behind this answer have changed. Ask again.', 409);
      }
      return { answerId: stored.answerId, answer: stored.answer, documentIds: access.documentIds, pipelineCurrent: stored.answer?.pipelineVersion === INVESTIGATION_VERSION };
    },

    /**
     * Values the deterministic extractor reads from the case's own stored OCR pages, each with its page and a short
     * quote. No model call, nothing stored, no logging. Never returns the identity fields (policy number,
     * policyholder, insured members, premium).
     */
    async readFacts({ caseRecord }) {
      if (!readbackEnabled(env)) throw coded('READBACK_DISABLED', 'Reading values back is disabled.', 503);
      const { readable, excluded, knownIdentifiers } = await readableDocuments({ caseRecord });
      const documents = [];
      for (const { document, stored } of readable) {
        try {
          documents.push({
            documentId: document.id, documentKind: document.documentKind,
            fields: readbackFields(stored.pages.map(({ page, blocks }) => ({ page, blocks })), knownIdentifiers),
          });
        } catch { excluded.push({ documentId: document.id, reason: 'not_read' }); }
      }
      return { label: 'read_not_checked', notice: READBACK_NOTICE, documents, excluded };
    },

    /**
     * Passages (stored clauses) of the case's readable documents that match `query`, as short snippets with their page.
     * Same gate and flag as readFacts. No model call; the only write is the existing deterministic clause derivation
     * (an erasable derived store, as for questions). The query is never logged. Fail closed on identity: a clause is
     * dropped, whatever kind the classifier gave it, if it reads as schedule content or holds an identity label
     * (policy number, name, nominee, mobile, e-mail, date of birth, premium and the like); in what remains, e-mail
     * addresses and digit runs are masked and the document's own identity strings are hidden. Best effort: it cannot
     * know a name it was never told, so the route stays owner only (follow-up F3 for stronger masking).
     */
    async searchPassages({ caseRecord, query: rawQuery, limit: rawLimit }) {
      if (!readbackEnabled(env)) throw coded('READBACK_DISABLED', 'Reading values back is disabled.', 503);
      const invalid = message => coded('INVALID_REQUEST', message, 400);
      const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      if (query.length < 2 || query.length > 120) throw invalid('q must be 2 to 120 characters.');
      if (rawLimit !== null && rawLimit !== undefined && !/^[0-9]{1,2}$/.test(String(rawLimit))) throw invalid('limit must be a whole number from 1 to 10.');
      const limit = rawLimit === null || rawLimit === undefined ? 5 : Number(rawLimit);
      if (limit < 1 || limit > 10) throw invalid('limit must be a whole number from 1 to 10.');
      const { id: caseId, household_id: householdId } = caseRecord;
      const { readable, excluded, knownIdentifiers } = await readableDocuments({ caseRecord });
      const termsByDocument = new Map();
      const documentIds = [];
      for (const { document, stored } of readable) {
        let ensured;
        try { ensured = await ensureClauses({ householdId, caseId, documentId: document.id }); } catch (error) {
          if (Object.hasOwn(SKIP_REASONS, String(error?.code))) { excluded.push({ documentId: document.id, reason: 'not_read' }); continue; }
          throw error;
        }
        if (!ensured) { excluded.push({ documentId: document.id, reason: 'not_read' }); continue; }
        termsByDocument.set(document.id, identityTerms(stored.pages.map(({ page, blocks }) => ({ page, blocks })), knownIdentifiers));
        documentIds.push(document.id);
      }
      // Over-fetch: clauses dropped below must not leave the caller short of its limit.
      const found = documentIds.length
        ? await services.clauses.searchClauses({ householdId, caseId, documentIds, query, kinds: PASSAGE_KINDS, limit: 100 })
        : [];
      const passages = [];
      for (const clause of found) {
        if (!termsByDocument.has(clause.documentId) || !PASSAGE_KINDS.includes(clause.kind)) continue;
        const title = clause.sectionPath?.[0] ?? '';
        if (looksLikeSchedule(title, clause.text) || holdsIdentityLabel(title, clause.text)) continue;
        const terms = termsByDocument.get(clause.documentId);
        const hide = text => maskNumbers(hideIdentity(text, terms));
        passages.push({
          clauseId: clause.clauseId, documentId: clause.documentId, page: clause.page, kind: clause.kind,
          title: title ? squash(hide(title)).slice(0, MAX_TITLE_LENGTH) : null, snippet: snippetAround(hide(clause.text), query),
        });
        if (passages.length === limit) break;
      }
      // `truncated` appears only when the search stopped at its scan cap or time budget, so later matches may be missing.
      const insurerPassages = await insurerPassagesFor({ caseRecord, query, limit });
      return { label: 'passage_not_answer', notice: PASSAGE_NOTICE, query, passages, excluded, insurerPassages, ...(found.truncated === true ? { truncated: true } : {}) };
    },

    async get({ caseRecord, answerId }) {
      const householdId = caseRecord.household_id;
      const stored = await services.clauses.getAnswer({ householdId, caseId: caseRecord.id, answerId });
      const access = await requireAnswerAccess({ householdId, stored });
      return { ...publicAnswer(stored), current: await answerIsCurrent({ householdId, caseId: caseRecord.id, access }) };
    },
  });
}
