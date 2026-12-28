// Pure answer styling for a model chat answer: at most two sentences, no long quoted spans, one "(policy wording, page N)." reference,
// 280 characters at most. Code owns numbers, so styling only removes text and never adds a figure other than the page number.
import { contentTerms } from './clause-answer.js';

export const PAGE_REF_RE = /\s*\(policy wording, page \d+\)/gi;
const LONG_QUOTE_RE = /"[^"]{61,}"/g;
const QUOTE_PREFIX_MAX = 60;
const LEAD_IN_RE = /\b(?:it says|the policy says|the insurer's wording says|your policy says|according to|per the wording)\b/gi;

// A long quote is cut to a word-boundary prefix of its own text plus "…" (an exact substring: styling only removes text).
function shortenQuote(match) {
  const inner = match.slice(1, -1);
  if (inner.endsWith('…') && inner.length <= QUOTE_PREFIX_MAX + 1) return match;
  let prefix = inner.slice(0, QUOTE_PREFIX_MAX);
  if (!/\s/.test(inner[QUOTE_PREFIX_MAX] ?? '')) { const at = prefix.lastIndexOf(' '); if (at > 0) prefix = prefix.slice(0, at); }
  prefix = prefix.replace(/[\s.,;:!?-]+$/, '');
  return prefix ? `"${prefix}…"` : '';
}

const contentWords = text => text.replace(LEAD_IN_RE, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
const NEGATION = /\b(not|no|never|except|excluding|unless|without|neither|nor)\b|shall not|will not|not covered|excluded/i;
// An abbreviation such as Rs. or e.g. does not end a sentence.
const SENTENCE_SPLIT_RE = /(?<=[.!?])(?<!\b(?:Rs|INR|i\.e|e\.g)\.)\s+/i;
export const ANSWER_MAX_CHARS = 280;
export const ANSWER_MAX_SENTENCES = 2;

export function styleAnswer(text, { pageRef = null } = {}) {
  const original = String(text ?? '');
  const stripped = original.replace(PAGE_REF_RE, '').replace(LONG_QUOTE_RE, shortenQuote).replace(/[ \t]+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
  const sentences = stripped.split(SENTENCE_SPLIT_RE).filter(Boolean);
  // A dropped sentence that negates or excepts would leave a wrong "yes": keep the original text then.
  if (sentences.slice(ANSWER_MAX_SENTENCES).some(sentence => NEGATION.test(sentence))) return original;
  let body = sentences.slice(0, ANSWER_MAX_SENTENCES).join(' ').trim();
  if (!body || (new RegExp(LEAD_IN_RE.source, 'i').test(body) && contentWords(body) < 3) || /:$/.test(body)) return original;
  const hasRef = Number.isInteger(pageRef) && pageRef > 0;
  const suffix = hasRef ? ` (policy wording, page ${pageRef}).` : '';
  body = body.replace(/[.\s]+$/, '');
  const room = ANSWER_MAX_CHARS - (hasRef ? suffix.length : 0) - 1;
  let cutOff = false;
  if (body.length > room) {
    const cut = body.slice(0, room + 1);
    const at = cut.lastIndexOf(' ');
    const kept = (at > 0 ? cut.slice(0, at) : body.slice(0, room)).replace(/[.,;:\s]+$/, '');
    if (NEGATION.test(body.slice(kept.length))) return original;
    body = kept;
    cutOff = true;
  }
  if (!body) return original;
  if (cutOff) body = `${body}…`;
  return hasRef ? `${body}${suffix}` : (cutOff ? body : `${body}.`);
}

// Page of the cited insurer line whose text shares the most content terms with the answer; a tie, no overlap or no answer text keeps the first
// cited insurer line (the earlier rule), because the model lists ids in any order. insurerLines: [{ id, page, text? }] (id = the chunk id the model cites).
export function pageRefFor(usedChunkIds, insurerLines, answerText = '') {
  const byId = new Map((insurerLines ?? []).map(line => [line.id, line]));
  const cited = [];
  for (const id of usedChunkIds ?? []) if (byId.has(id) && !cited.includes(byId.get(id))) cited.push(byId.get(id));
  if (cited.length === 0) return null;
  const pageOf = line => (Number.isInteger(line.page) && line.page > 0 ? line.page : null);
  const answerTerms = new Set(contentTerms(String(answerText ?? '')));
  if (cited.length > 1 && answerTerms.size > 0) {
    const overlaps = cited.map(line => contentTerms(String(line.text ?? '')).filter(term => answerTerms.has(term)).length);
    const best = Math.max(...overlaps);
    if (best > 0 && overlaps.filter(count => count === best).length === 1) return pageOf(cited[overlaps.indexOf(best)]);
  }
  return pageOf(cited[0]);
}

// A number, amount, percent or duration the model wrapped in double quotes ("30" days, "30 days", "2%") is unwrapped. Removes quote characters
// only, so the digits of the answer are unchanged for the number check. Quoted text that is not a bare number-with-unit ("Shared room category")
// stays quoted. An odd count of quotes means the pairing is unknown, so the text is returned untouched; pairs are read left to right and a
// quote inside a pair is never treated as the start of a new one (a nested "the "30" day limit" is left alone).
const QUOTED_NUMBER = /^(?:INR|Rs\.?|₹)?\s?\d[\d,.]*\s?(?:%|lakhs?|crore|(?:consecutive\s+)?(?:days?|weeks?|months?|years?|hours?))?$/i;
export function unquoteNumbers(text) {
  const original = String(text ?? '');
  const parts = original.split('"');
  if (parts.length % 2 === 0) return original;
  // A pair is unwrapped only when a non-word character (or the text edge) sits on both sides, so removing the quotes can never join
  // two figures into a new one ("2""5" or Rs 5"10" keep their quotes).
  const wordChar = /[\p{L}\p{N}]/u;
  return parts.map((part, index) => {
    if (index % 2 === 0) return part;
    const before = parts[index - 1].slice(-1);
    const after = parts[index + 1].slice(0, 1);
    // An empty segment between two pairs means the pairs touch ("2""5"), which also counts as joined.
    const touchesBefore = parts[index - 1] === '' && index - 1 > 0;
    const touchesAfter = parts[index + 1] === '' && index + 1 < parts.length - 1;
    const isolated = !wordChar.test(before) && !wordChar.test(after) && !touchesBefore && !touchesAfter;
    return isolated && QUOTED_NUMBER.test(part) ? part : `"${part}"`;
  }).join('');
}
