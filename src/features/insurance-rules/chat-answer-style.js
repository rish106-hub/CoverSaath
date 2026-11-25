// Pure answer styling for a model chat answer: at most two sentences, no long quoted spans, one "(policy wording, page N)." reference,
// 280 characters at most. Code owns numbers, so styling only removes text and never adds a figure other than the page number.
const PAGE_REF_RE = /\s*\(policy wording, page \d+\)/gi;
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
export const ANSWER_MAX_CHARS = 280;
export const ANSWER_MAX_SENTENCES = 2;

export function styleAnswer(text, { pageRef = null } = {}) {
  const original = String(text ?? '');
  const stripped = original.replace(PAGE_REF_RE, '').replace(LONG_QUOTE_RE, shortenQuote).replace(/[ \t]+/g, ' ').replace(/\s+([.,;:!?])/g, '$1').trim();
  const sentences = stripped.split(/(?<=[.!?])\s+/).filter(Boolean);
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

// Page of the first cited insurer line, else null. insurerLines: [{ id, page }] (id = the chunk id the model cites).
export function pageRefFor(usedChunkIds, insurerLines) {
  const byId = new Map((insurerLines ?? []).map(line => [line.id, line.page]));
  for (const id of usedChunkIds ?? []) {
    if (byId.has(id)) { const page = byId.get(id); return Number.isInteger(page) && page > 0 ? page : null; }
  }
  return null;
}
