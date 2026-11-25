import { ANSWER_CARD_LIMITS } from '../../contracts/answer-card.js';
import { canonical } from './clause-answer.js';

// B5: an insurer quote of at most ANSWER_CARD_LIMITS.quote characters, an exact (whitespace-squashed) substring of the wording line,
// chosen around the question's own terms and numbers instead of always the start of the line. The chat answer guard (quote_exact) needs
// a contiguous substring of the evidence, not a prefix, so a window that starts inside a sentence passes. Pure and deterministic.
// The ellipsis markers are NOT part of the quote: the caller shows them outside the exact text (leading before the opening mark).

const squash = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
// A window that starts after a negation in its own sentence would drop it ("shall not be liable ... cataract"): that start is invalid.
const NEGATION = /\b(not|no|never|except|excluding|unless|without|neither|nor)\b|shall not|will not|\bExcl\d/i;
const SUBCLAUSE_START = /(?:[.;:,] | and | where )$/;

/** The start of the line, cut at a word boundary within the limit (same rule as chat-answer-card quoteFrom). */
function lineStart(clean, limit) {
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return (space > limit / 2 ? cut.slice(0, space) : cut).trim();
}

function hitsIn(window, terms) {
  const lower = window.toLowerCase();
  const words = canonical(lower).split(/[^\p{L}\p{N}%]+/u).filter(Boolean);
  let hits = 0;
  for (const term of terms) {
    if (/\d/.test(term) ? lower.includes(term) : words.some(word => word.startsWith(term))) hits += 1;
  }
  return hits;
}

/**
 * @param {string} text   the wording line
 * @param {string[]} focus lower-case content terms of the question (stems match as word prefixes) and its numbers or percents
 * @returns {{ quote: string, leading: boolean, trailing: boolean }}
 */
export function quoteAround(text, focus = [], limit = ANSWER_CARD_LIMITS.quote) {
  const clean = squash(text);
  if (clean.length <= limit) return { quote: clean, leading: false, trailing: false };
  const terms = [...new Set((focus ?? []).map(term => String(term).toLowerCase().trim()).filter(Boolean))];
  const fallback = () => { const quote = lineStart(clean, limit); return { quote, leading: false, trailing: quote.length < clean.length }; };
  if (terms.length === 0) return fallback();
  const baseHits = hitsIn(lineStart(clean, limit), terms);
  let best = null;
  for (let start = 0; start < clean.length; start += 1) {
    if (start > 0 && clean[start - 1] !== ' ') continue;
    if (clean[start] === ' ') continue;
    let end = Math.min(clean.length, start + limit);
    if (end < clean.length && clean[end] !== ' ') {
      const space = clean.lastIndexOf(' ', end);
      if (space <= start) continue;
      end = space;
    }
    const sentenceStart = Math.max(clean.lastIndexOf('. ', start - 1), clean.lastIndexOf('; ', start - 1)) + 2;
    if (start > sentenceStart && NEGATION.test(clean.slice(Math.max(0, sentenceStart), start))) continue;
    const window = clean.slice(start, end).trim();
    if (window.length === 0) continue;
    const hits = hitsIn(window, terms);
    if (hits === 0) continue;
    const score = hits + (/[\d%]/.test(window) ? 1 : 0) + (start === 0 || SUBCLAUSE_START.test(clean.slice(Math.max(0, start - 7), start)) ? 0.5 : 0);
    if (best === null || score > best.score) best = { window, hits, score };
  }
  if (best === null || best.hits <= baseHits) return fallback();
  const quote = best.window;
  const result = { quote, leading: !clean.startsWith(quote), trailing: !clean.endsWith(quote) };
  if (!clean.includes(quote) || quote.length > limit || /^\s|\s$/.test(quote)) return fallback();
  return result;
}

/** What the reply shows: a leading cut puts the ellipsis before the opening mark, a trailing cut inside the closing mark (as before). */
export const displayQuote = ({ quote, leading, trailing }) => `${leading ? '…' : ''}"${quote}${trailing ? '…' : ''}"`;
