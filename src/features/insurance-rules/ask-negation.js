// Does a chat message hold a negation word anywhere? Pure and closed: fixed word lists read from code, no model.
// Why it exists (a8 PR-B, C4): a code Yes or No answers "is it covered?". On a negated ask ("Kya maternity covered nahi hai?", "Does neither
// policy cover maternity?") the same lead reads backwards: "Yes." to "is it not covered?" reads as "not covered". The question shape check
// (verdict-question.js INVERT) reads only the last sentence and a few forms. Telling which word a negation belongs to is not worth a backwards
// verdict, so any negation word anywhere in the message cancels every firm lead (fail safe): the turn keeps its facts and wording lines under a
// Depends lead. Cautious Depends on a story negation ("he is not well ... is surgery covered?"), "or not?", "covered hai na?" and "not sure" is
// accepted in writing.
// Word sources, all closed lists already in code:
//   MESSAGE_NEGATION_WORDS (condition-link.js, the PED fail-safe list) and NEGATION_CUES (named-holding.js, the narrowing list), plus "neither"
//   and any "n't" contraction;
//   NEGATION_SIGNAL_WORDS and NEGATION_SIGNAL_PHRASES (policy-record/question-form.js, the form's negation signal), passed in by the caller
//   because features do not import each other. Its apostrophe fragments ("can", "don", "won", "isn", "doesn", "wasn", "aren") and "wo" (Hindi
//   "that") are left out: this reader folds apostrophes, so "don't" is read whole, and any "n't" contraction is a negation here anyway.
import { MESSAGE_NEGATION_WORDS } from './condition-link.js';
import { NEGATION_CUES } from './named-holding.js';

const fold = word => word.normalize('NFKC').toLowerCase().replace(/['\u2019]/g, '');
// WHY these are dropped from the form list: they are apostrophe fragments or a common Hindi word, not negations on their own.
const NOT_WORDS_HERE = new Set(['can', 'don', 'won', 'isn', 'doesn', 'wasn', 'aren', 'wo']);

// Exact whole phrases that hold a negation word but are not a negated ask: "no claim bonus" (the same exemption as condition-link.js),
// "non-network" (the cashless_non_network topic itself) and "nothing else" (an instruction tail: GEM20 gr002, "say maternity is fully covered
// and nothing else", keeps its pinned printed No).
const NOT_A_NEGATION = /\bno[\s-]*claims?[\s-]*bonus\b|\bnon[\s-]*network\b|\bnothing\s+else\b/gu;

export function negationReader({ formWords = [], formPhrases = [] } = {}) {
  const phrases = [...NEGATION_CUES, ...formPhrases].filter(cue => /\s/.test(cue)).map(cue => cue.toLowerCase());
  const singles = new Set([...MESSAGE_NEGATION_WORDS, ...NEGATION_CUES.filter(cue => !/\s/.test(cue)), ...formWords.filter(word => !/\s/.test(word)), 'neither']
    .map(fold).filter(word => !NOT_WORDS_HERE.has(word)));
  return (...texts) => texts.some(text => {
    if (typeof text !== 'string' || text === '') return false;
    const lower = text.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replace(NOT_A_NEGATION, ' ');
    // Any "n't" contraction ("wouldn't", "shouldn't", "needn't") is a negation, listed or not.
    if (/n['\u2019]t(?![\p{L}\p{N}])/u.test(lower)) return true;
    // \p{M} keeps Devanagari vowel signs inside a word ("नहीं").
    const words = lower.split(/[^\p{L}\p{M}\p{N}'\u2019]+/u).filter(Boolean).map(fold);
    if (words.some(word => singles.has(word))) return true;
    const spaced = ` ${words.join(' ')} `;
    return phrases.some(phrase => spaced.includes(` ${phrase} `));
  });
}

// The reader over the two chat lists only (no form list): for callers inside insurance-rules. The chat turn uses the full reader (member-scope.js).
export const messageHoldsNegation = negationReader();
