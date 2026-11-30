// Evidence spans to display quotes (T3.7b). The chat model returns, per cited fact, the exact span of the text it was shown. That text
// went through the privacy gate (placeholders, formatted values), so it is not always the printed policy text. This module maps each
// span back to the printed text of the same source and cuts a display quote (at most ANSWER_CARD_LIMITS.quote characters, an exact
// squashed substring of that printed text) around it, with the document id and page from the stored evidence and the T3.5 `view`.
//
// Why it never rejects: a model call is paid for; throwing the answer away because a span could not be located would waste it. A span
// that crosses a gated placeholder or is not found falls back to quote-window.js on the same source. Only an evidence item that names
// an unknown fact_id is dropped, and only that item.
//
// Pure apart from the injected `resolveView`; no model call and no storage access.

import { ANSWER_CARD_LIMITS } from '../../contracts/answer-card.js';
import { quoteAround } from '../../features/insurance-rules/quote-window.js';

const squash = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
// Gate placeholders in every spelling the chat path can hold: {{NAME_1}}, {{PASSAGE_NAME_1}}, <NAME_1>, [NAME_1], [member:mother].
const PLACEHOLDER = /\{\{[^{}]*\}\}|<[A-Z][A-Z_]*_\d+>|\[[A-Z][A-Z_]*_\d+\]|\[member:[a-z_]+\]/;
const PLACEHOLDER_GLOBAL = new RegExp(PLACEHOLDER.source, 'g');

const holdsPlaceholder = text => PLACEHOLDER.test(text);

/** The longest piece of the printed text that holds no placeholder, as a last resort when every window would show one. */
function placeholderFreePiece(printed, anchor, limit) {
  const pieces = printed.split(PLACEHOLDER_GLOBAL).map(piece => piece.trim()).filter(piece => piece.length > 0);
  if (pieces.length === 0) return '';
  const anchored = anchor ? pieces.find(piece => piece.includes(anchor)) : undefined;
  const chosen = anchored ?? pieces.reduce((best, piece) => (piece.length > best.length ? piece : best), '');
  return quoteAround(chosen, [], limit).quote;
}

/** A window of at most `limit` characters that contains printed[start, end), cut at word boundaries, preferring the sentence start. */
function windowAround(printed, start, end, limit) {
  if (printed.length <= limit) return printed;
  const sentenceStart = Math.max(printed.lastIndexOf('. ', start - 1), printed.lastIndexOf('; ', start - 1)) + 2;
  let from = sentenceStart > 1 && end - sentenceStart <= limit ? sentenceStart : Math.max(0, start - Math.floor((limit - (end - start)) / 2));
  // A start inside a word moves forward to the next word, never past the span.
  while (from > 0 && from < start && printed[from - 1] !== ' ') from += 1;
  let to = Math.min(printed.length, from + limit);
  while (to < printed.length && to > end && printed[to] !== ' ') to -= 1;
  return printed.slice(from, Math.max(to, end)).trim();
}

/**
 * The display quote for one span. `located` says the span itself sits inside the quote; false means the fallback window was used.
 * @param {string} printedText the printed text of the source (stored evidence quote or ungated clause text)
 * @param {string} span        the model's span (exact characters of the gated text it saw)
 */
export function quoteForSpan({ printedText, span, focus = [], limit = ANSWER_CARD_LIMITS.quote }) {
  const printed = squash(printedText);
  const wanted = squash(span);
  if (!printed) return { quote: '', located: false };
  const index = wanted && !holdsPlaceholder(wanted) ? printed.indexOf(wanted) : -1;
  let quote;
  let located = false;
  if (index >= 0 && wanted.length <= limit) {
    quote = windowAround(printed, index, index + wanted.length, limit);
    located = printed.includes(quote) && quote.includes(wanted);
  }
  if (!located) quote = quoteAround(printed, focus, limit).quote;
  // The quote is shown to the person: it never carries a gate placeholder, and always stays an exact substring within the limit.
  if (holdsPlaceholder(quote)) { quote = placeholderFreePiece(printed, located ? wanted : '', limit); located = located && quote.includes(wanted); }
  if (!quote || quote.length > limit || !printed.includes(quote)) return { quote: '', located: false };
  return { quote, located };
}

/**
 * @param {Array<{fact_id: string, span: string}>} evidence the validated model `evidence` array
 * @param {Map<string, {printedText: string, documentId?: string|null, page?: number|null, excluded?: boolean}>} candidates by fact_id as sent to the model
 * @param {string[]} focus question terms for the fallback window
 * @param {(documentId: string, page: number|null) => Promise<{documentId: string, page: number}|null>} [resolveView] T3.5 resolver; null when absent
 * @returns {Promise<Array<{factId: string, quote: string, documentId: string|null, page: number|null, view: object|null, located: boolean}>>}
 */
export async function resolveEvidenceSpans({ evidence, candidates, focus = [], resolveView = null }) {
  const resolved = [];
  const seen = new Set();
  for (const item of Array.isArray(evidence) ? evidence : []) {
    const candidate = candidates.get(item?.fact_id);
    // Unknown fact_id: this item only is dropped. Member PED end dates are answered by code (T3.2), never sourced from a model span.
    if (!candidate || candidate.excluded === true || seen.has(item.fact_id)) continue;
    const { quote, located } = quoteForSpan({ printedText: candidate.printedText, span: item.span, focus });
    if (!quote) continue;
    seen.add(item.fact_id);
    const documentId = candidate.documentId ?? null;
    const page = Number.isInteger(candidate.page) ? candidate.page : null;
    let view = null;
    if (resolveView && documentId) {
      try { view = (await resolveView(documentId, page)) ?? null; } catch { view = null; }
    }
    resolved.push({ factId: item.fact_id, quote, documentId, page, view, located });
  }
  return resolved;
}
