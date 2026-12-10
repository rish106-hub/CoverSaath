// Spelling-typo detection and code-applied fixes for chat questions (RW2-T3, flag CHAT_TYPO_ROUTE_ENABLED).
// Why it exists: a misspelled topic word ("perid", "catarct") defeats the keyword path and retrieval, but the router model must never be trusted to
// rewrite the question. Code marks suspect tokens, the router only proposes, and code applies a proposal only when it is a near topic word that is
// neither an inflection of the suspect nor a word the person already typed. The person's own words are kept; only the misspelled token changes.
// Pure: no I/O, no model, no storage.
import { RESIDUAL_FRAME, STOPWORDS } from './clause-answer.js';
import { STORY_WORDS } from './story-focus.js';

export const TOPIC_VOCAB = new Set(`waiting period periods cataract hernia knee joint replacement hip hysterectomy piles tonsil maternity delivery pregnancy pregnant caesarean
surgery operation procedure hospital hospitalisation hospitalization admission admitted room rent icu intensive copayment copay sublimit preexisting existing disease diseases
insured covered coverage cover exclusion excluded exclusions premium renewal deductible restoration bonus cashless network ambulance daycare ayurvedic ayurveda homeopathic
homeopathy ayush mental portability cosmetic plastic dental diabetes cancer dialysis chemotherapy fracture accident claim claims reimbursement policy limit treatment
expenses charges`.split(/\s+/));
// Common English words that sit within 1-2 edits of a topic word. Closed; a hit here is never a typo.
const KNOWN = new Set(`went sent rest rents renting rented cover covers covering covered hospitals limits limited claims claimed policies treatments periods surgeries operations
procedures diseases deliveries charge charged expense expenses premiums renewals renew renewed existing exist exists admit admits joints knees insure insurer insurers insurance
waited wait waits limit plans plan plastic period after over other ever never`.split(/\s+/));
const FORMS = new Set([...TOPIC_VOCAB].flatMap(word => [word, `${word}s`, `${word}es`]));
const STOP = new Set([...STOPWORDS, ...STORY_WORDS, ...RESIDUAL_FRAME]);

// Damerau-Levenshtein distance (optimal string alignment): a swap of two letters ("perid" vs "period") counts as one edit.
const editDistance = (a, b) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
};
// One edit for a 4-5 letter token, two for 6 or more, and the same first letter (a wrong first letter is rarely a typo).
export const near = (token, word) => {
  const max = token.length >= 6 ? 2 : 1;
  return Math.abs(word.length - token.length) <= max && word[0] === token[0] && editDistance(token, word) <= max;
};
const wordsOf = text => String(text ?? '').normalize('NFKC').toLowerCase().match(/[a-z]+/g) ?? [];
const baseOf = word => word.replace(/(?:ies|ing|ed|es|er|s|y)$/, '');

/** Tokens that are not known words but sit near a topic word. `knownTerms(token)` is true when the linked pack prints the token (a real word). */
export function typoSuspects(message, { knownTerms = () => false } = {}) {
  return [...new Set(wordsOf(message).filter(token => token.length >= 4 && !FORMS.has(token) && !KNOWN.has(token) && !STOP.has(token) && !knownTerms(token)
    && [...TOPIC_VOCAB].some(word => near(token, word))))];
}

/**
 * The person's message with only the proposed spelling fixes applied, or null when no fix applies. A candidate comes from the router's canonical
 * and must be a topic word near the suspect. Rejected: an inflection of the suspect (T3-C2, "deliver" must never become "delivery", which would
 * ask a maternity question), and a word the person already typed (T3-C3, "pills" must not become "piles" when they wrote "piles" elsewhere).
 * Two distinct candidates for one suspect fix nothing for that suspect.
 */
export function applySpellingFixes(message, suspects, canonical) {
  const typed = new Set(wordsOf(message));
  const candidates = wordsOf(canonical).filter(word => FORMS.has(word));
  let fixedText = String(message);
  let fixedCount = 0;
  for (const suspect of suspects) {
    const hits = [...new Set(candidates.filter(word => near(suspect, word) && baseOf(word) !== baseOf(suspect) && !word.startsWith(suspect) && !typed.has(word)))];
    if (hits.length === 1) { fixedText = fixedText.replace(new RegExp(`\\b${suspect}\\b`, 'gi'), hits[0]); fixedCount += 1; }
  }
  return fixedCount > 0 ? fixedText : null;
}
