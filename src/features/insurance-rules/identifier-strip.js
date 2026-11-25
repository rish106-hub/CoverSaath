// Removes personal identifiers from a chat message so the question beside them can still be answered.
// Why it exists: a person who pastes an Aadhaar, policy number, phone or email next to a real question used to get only a
// fixed privacy line. The privacy gate (ai-analysis) owns identifier detection; this module only composes it, so no
// identifier pattern is written here and none can drift from the gate. Pure: no model, database or network.
import { sanitizeEvidenceTextForStorage } from '../ai-analysis/privacy-evidence-gate.js';
import { classifyChatMessage } from './chat-intent.js';

export const REMOVED_MARKER = '[removed]';

// Gate placeholder kind -> the kind reported to the chat service. A kind not listed keeps its lower-case gate name.
const KIND_BY_PLACEHOLDER = Object.freeze({
  GOV_ID: 'government_id', IDENTIFIER: 'policy_number', PHONE: 'phone', EMAIL: 'email', NAME: 'name', DOB: 'date_of_birth',
  ADDRESS: 'address', PAN: 'pan', BANK: 'bank_account', PASSPORT: 'passport', HEALTH_ID: 'health_id',
});
const GATE_PLACEHOLDER = /<([A-Z]+(?:_[A-Z]+)*)_[1-9][0-9]{0,5}>/g;
// A label left behind by a removed value ("my aadhaar is [removed]", "Policy no: [removed]") and a self-introduction ("I am [removed]"). Only these
// spans leave the question, never the whole clause, so a question written in the same clause survives. The label must be followed by a [removed]
// marker, so a label word with no identifier after it (for example "passport: overseas treatment covered?") is never touched.
// These are phrase lists, not identifier detectors.
const LABEL_BEFORE_REMOVED = /(?:\b(?:my|the)\s+)?\b(?:aadhaa?r(?:\s+card)?|uid|pan(?:\s+card)?|uhid|policy\s*(?:no|num(?:ber)?|#)|member\s*(?:no|number|id)|claim\s*(?:no|number|id)|customer\s*id|passport|abha|mobile|phone|ph|contact|email|e-mail|mail\s*id|dob|date\s+of\s+birth|d\.o\.b|card\s+(?:no\.?|number)|my\s+name(?:\s+is)?|name\s*[:\-]|call\s+me(?:\s+(?:at|on))?|i\s+am|i'm|this\s+is|my\s+name\s+is)\b\.?(?:\s*(?:no\.?|number|num|id|is|was|:|-|=))*\s*\[removed\]/giu;
// The gate cannot see an unlabelled name, so a self-introduction followed by capitalised words is removed, but only when those words are not
// ordinary sentence words: "I am Not Covered for cataract" and "I am Diabetic" are questions about cover, not names.
const INTRODUCTION_STOP = new Set(['not', 'no', 'never', 'covered', 'sure', 'unsure', 'diabetic', 'pregnant', 'hindu', 'undivided', 'family', 'member', 'insured', 'eligible', 'married', 'single', 'senior', 'citizen', 'employee', 'student', 'working', 'retired', 'a', 'an', 'the', 'hospitalised', 'hospitalized', 'admitted', 'unemployed', 'disabled', 'handicapped', 'overweight', 'smoker', 'nonsmoker', 'vegetarian', 'abroad', 'nri', 'policyholder', 'proposer', 'nominee', 'dependent', 'dependant', 'widowed', 'divorced']);
const INTRODUCTION = /(?:^|[.,;!?])[,\s]*(?:(?:[Hh]i|[Hh]ello|[Hh]ey)[,\s]*)?(?:[Ii]\s+am|[Ii]'m|[Tt]his\s+is)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})(?=\s*(?:[,.;!?]|$|\s+(?:and|here|from)\b))/gu;
// An explicit name label, so any words after it are the name.
const NAME_LABEL = /\b(?:my\s+name\s+is|name\s*[:\-])\s+([a-z]+(?:\s+[a-z]+){0,2}?)(?=\s*(?:[,.;!?]|$|\s+(?:and|is|are|does|do|can|will|what|how|my)\b))/giu;
const looksLikeName = words => {
  const parts = words.toLowerCase().split(/\s+/);
  if (parts.some(word => INTRODUCTION_STOP.has(word))) return false;
  const { intent, factKeys } = classifyChatMessage(words);
  return factKeys.length === 0 && intent !== 'coverage_question';
};
const dropIntroduction = text => text.replace(INTRODUCTION, (hit, words) => (looksLikeName(words) ? ' ' : hit)).replace(NAME_LABEL, ' ');

// "my policy number is X", "DOB was 01/02/1980": the gate's labelled rules expect the value right after the label (":", "#", a dash or a space),
// so a copula between them hides the value. Only for these labels, and only when the next token looks like a value (a 4+ character token with a
// digit, an e-mail, or a day-month / month-day date), the copula is rewritten to ": " before the gate runs. This is a separator rewrite, not an
// identifier detector: the gate still decides what is an identifier. "contact number" is left out on purpose: "the insurer contact number is
// 1800-..." is a public helpline, and a user's own mobile is still caught by the mobile and phone labels and the gate's unlabelled mobile rule.
const COPULA_LABEL = /\b(policy\s*(?:no\.?|num(?:ber)?|#)|member\s*(?:id|no\.?|number)|customer\s*id|certificate\s*(?:no\.?|number)|claim\s*(?:id|no\.?|number)|aadhaa?r(?:\s*(?:no\.?|number))?|uid|pan(?:\s*(?:no\.?|number))?|mobile(?:\s*(?:no\.?|number))?|phone(?:\s*(?:no\.?|number))?|e-?mail(?:\s*id)?|dob|d\.o\.b\.?|date\s+of\s+birth|birth\s*date)\s+(?:is|was)(?:\s*[:\-]\s*|\s+)(?=(?=\S{0,24}\d)\S{4,}|\S+@|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\p{L}*\.?\s+\d{1,2}\b)/giu;
const joinCopula = text => text.replace(COPULA_LABEL, '$1: ');

/**
 * { cleaned, removed, question } for one message. `cleaned` keeps every word and swaps each identifier for "[removed]".
 * `removed` lists the identifier kinds found. `question` is `cleaned` without each identifier's label
 * ("my aadhaar is [removed]") and any self-introduction ("I am Asha Verma"), so the label cannot trip a fixed-answer rule meant for a bare identifier question.
 * Fails closed to "nothing removed" when the gate refuses the text (the later model gate still applies).
 * `knownIdentifiers` are the household's own names, dates, phones and emails, which the gate removes wherever they appear.
 */
export function stripIdentifiers(message, { knownIdentifiers = [] } = {}) {
  const text = typeof message === 'string' ? message : '';
  const unchanged = { cleaned: text, removed: [], question: text };
  if (text.trim() === '') return unchanged;
  let gated;
  try { gated = sanitizeEvidenceTextForStorage(joinCopula(text), { knownIdentifiers }).text; } catch { return unchanged; }
  const kinds = new Set();
  const swapped = gated.replace(GATE_PLACEHOLDER, (_hit, kind) => { kinds.add(KIND_BY_PLACEHOLDER[kind] ?? kind.toLowerCase()); return REMOVED_MARKER; });
  if (kinds.size === 0) return unchanged;
  const cleaned = swapped.replace(/\s+/g, ' ').trim();
  const question = dropIntroduction(swapped.replace(LABEL_BEFORE_REMOVED, ' ').replace(/\s+/g, ' ')).replace(/\[removed\](?:\s+here\b)?/g, ' ').replace(/^(?:hi|hello|hey)\b[\s,!.]*/i, '')
    .replace(/\s+/g, ' ').replace(/^[\s,;:\-\u2013\u2014.]+|[\s,;:\-\u2013\u2014]+$/gu, '').trim();
  return { cleaned, removed: [...kinds].sort(), question };
}
