import { contentTerms, WEAK } from './clause-answer.js';
import { lastAsk } from './verdict-question.js';

// FIX-N036 (issue #400): "does <rule> apply ..." answered by the model from one side of a rule the insurer's wording prints both ways.
// Pure and closed: fixed word lists, no model, no I/O. Model text never reaches the decision; the caller passes only the printed insurer lines the
// model cited and the other insurer lines it was shown.
//
// The question asks whether a rule applies. The model cited a line that says the rule does not apply (or does), and another line it was shown, on
// every topic word of the question, says the opposite ("Proportionate deduction shall not be applicable to 'ICU charges'" next to "... then
// Proportionate deduction as stated above shall only apply on ICU / ICCU room charges ..."). The model must not pick one side: code shows both
// printed lines instead (same rule as G9 for a benefit line next to an exclusion line, and as the clause verdict's conflict loop).
// Returns null, or { lines: [contrary, cited], focus } (the insurer line objects as given; focus = quote focus words).

const APPLY_ASK = /\bappl(?:y|ies|ied|icable)\b/i;
// "shall not apply", "will not apply", "does not apply", "not applicable", "shall not be applicable", "not be applied", "won't apply".
const NOT_APPLY_G = /\bnot\s+(?:be\s+)?(?:apply|applies|applicable|applied)\b|\b(?:won't|doesn't|don't|shan't)\s+apply\b/gi;
// "shall apply", "shall only apply", "will also apply", "shall be applicable", "applies", "is applicable". Read only on the text left after every
// negated form above is removed, so "shall not apply" never counts as a "shall apply".
const DOES_APPLY = /\b(?:shall|will|would|must|should)\s+(?:only\s+|also\s+|then\s+|still\s+)?(?:be\s+)?(?:apply|applicable|applied)\b|\bapplies\b|\b(?:is|are)\s+(?:also\s+|only\s+)?applicable\b/i;

/** 'not' | 'does' | 'both' | null: how a printed line says a rule applies. */
export function applySide(text) {
  const line = String(text ?? '').normalize('NFKC');
  const negated = line.match(NOT_APPLY_G) !== null;
  const positive = DOES_APPLY.test(line.replace(NOT_APPLY_G, ' '));
  return negated && positive ? 'both' : negated ? 'not' : positive ? 'does' : null;
}

// The question's topic words: every content word of the last ask but the apply word itself and the weak frame words (wait, period, treatment ...).
const topicOf = question => contentTerms(lastAsk(question) ?? '').filter(term => !/^appl/.test(term) && !WEAK.has(term));
const carriesAll = (text, terms) => { const have = new Set(contentTerms(text)); return terms.every(term => have.has(term)); };

/**
 * question: the question asked (its last sentence is read). cited: [{ line, page, ... }] insurer lines the model cited.
 * shown: [{ line, page, ... }] the other insurer lines the model was shown, in the order it was shown them.
 */
export function oneSidedApply({ question, cited = [], shown = [] }) {
  const ask = lastAsk(question);
  if (!ask || !APPLY_ASK.test(ask)) return null;
  const terms = topicOf(question);
  if (terms.length === 0) return null;
  const onTopic = list => (Array.isArray(list) ? list : []).filter(item => typeof item?.line === 'string' && carriesAll(item.line, terms));
  const citedSides = onTopic(cited).map(item => ({ item, side: applySide(item.line) })).filter(entry => entry.side !== null);
  // The model cited no line that says either way, or already cited both sides (one line or two): nothing one-sided to correct.
  if (citedSides.length === 0) return null;
  const sides = new Set(citedSides.map(entry => entry.side));
  if (sides.has('both') || sides.size > 1) return null;
  const side = citedSides[0].side;
  const contrary = onTopic(shown).find(item => { const other = applySide(item.line); return other === 'both' || (other !== null && other !== side); });
  if (!contrary) return null;
  const lines = [contrary, citedSides[0].item];
  return Object.freeze({ lines, focus: ['appl', ...new Set(lines.flatMap(item => governed(item.line)))] });
}

// The words an apply phrase governs ("shall only apply on ICU / ICCU room charges"): up to six words after it. The caller cuts each quote around them,
// so a long line is quoted where it says what the rule applies to, not where the topic words first appear.
const APPLY_PHRASE_G = new RegExp(`${NOT_APPLY_G.source}|${DOES_APPLY.source}`, 'gi');
function governed(line) {
  const text = String(line ?? '').normalize('NFKC');
  const out = [];
  for (const match of text.matchAll(APPLY_PHRASE_G)) out.push(...contentTerms(text.slice(match.index + match[0].length).split(/\s+/).slice(0, 7).join(' ')));
  return out;
}
