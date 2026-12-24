// Does a chat message hold a negation word anywhere? Pure and closed: fixed word lists read from code, no model.
// Why it exists (a8 base fix C4): a code Yes or No answers "is it covered?". On a negated ask ("Kya maternity covered nahi hai?", "Does neither
// policy cover maternity?") the same lead reads backwards: "Yes." to "is it not covered?" reads as "not covered". Telling which word a negation
// belongs to is not worth a backwards verdict, so any negation word anywhere in the message cancels the firm lead (fail safe): the turn keeps its
// facts and wording lines under a Depends lead. Cautious Depends on a story negation ("he is not well ... is surgery covered?") is accepted in writing.
// Word sources: MESSAGE_NEGATION_WORDS (condition-link.js, the PED fail-safe list) and NEGATION_CUES (named-holding.js, the narrowing list), plus
// "neither", which is in neither list.
import { MESSAGE_NEGATION_WORDS } from './condition-link.js';
import { NEGATION_CUES } from './named-holding.js';

const fold = word => word.replace(/['\u2019]/g, '');
const SINGLE_WORDS = new Set([...MESSAGE_NEGATION_WORDS, ...NEGATION_CUES.filter(cue => !/\s/.test(cue)), 'neither'].map(fold));
const PHRASES = NEGATION_CUES.filter(cue => /\s/.test(cue));

// One exact whole phrase holds a negation word but names a benefit, not a negated ask: "no claim bonus" (same exemption as condition-link.js).
const NOT_A_NEGATION = /\bno[\s-]*claims?[\s-]*bonus\b/g;

export function messageHoldsNegation(...texts) {
  return texts.some(text => {
    if (typeof text !== 'string' || text === '') return false;
    const lower = text.normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replace(NOT_A_NEGATION, ' ');
    const words = lower.split(/[^\p{L}\p{N}'\u2019]+/u).filter(Boolean).map(fold);
    // Any "n't" contraction ("wouldn't", "shouldn't", "needn't") is a negation, listed or not.
    if (/n['\u2019]t(?![\p{L}\p{N}])/u.test(lower) || words.some(word => SINGLE_WORDS.has(word))) return true;
    const spaced = ` ${words.join(' ')} `;
    return PHRASES.some(phrase => spaced.includes(` ${phrase} `));
  });
}
