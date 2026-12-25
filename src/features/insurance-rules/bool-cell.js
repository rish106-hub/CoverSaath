// Reads a yes/no cover cell of the person's own policy schedule: "<label>: <value>". Pure and closed, no model.
// Why it exists (a8 base fix C1, round 2): a model reading of a yes/no key can come from a cell that does not say yes or no ("Maternity cover: Nil
// waiting period", "Covered as an optional add-on, not opted", "Day Care Procedures: NA"). An open list of bad words missed most real forms, so the rule
// is the other way round (fail safe): a cell holds a reading ONLY when the whole quote is a closed label, ":" and exactly one closed whole value, followed by nothing,
// whitespace or one full stop. Any other text (a tail, a qualifier, a dash, a section reference, an amount, a "|" column, two values, a pending note, an
// asterisk) is unclear: no Yes, no No and no value line comes from it. Money, duration and percent readings are not judged here ("Co-payment: Nil" is a zero).

// The label stem of each yes/no cover key (fact-verdict.js reads its topics from here). WHY one table: the verdict and the chat intake must judge a
// cell with the same predicate.
export const BOOL_COVER_STEMS = Object.freeze({
  maternity_covered: /maternity|delivery/i,
  day_care_covered: /day\s*-?\s*care/i,
  mental_health_covered: /mental/i,
  restoration_available: /restor|recharge|reinstat|refill/i,
  cashless_non_network: /cashless/i,
});
// The label is closed too (lead pin 2026-12-24): the quote opens with the topic stem (its word may run on: "Restore", "Maternity"), then only these
// filler words, separated by spaces or hyphens, then ":". Any other word ("Opted", "Add-on", "Rider", "Optional", "Waiting", a plan name, a second
// topic) or any text before the stem makes the cell unclear.
const FILLER = ['benefits?', 'cover', 'coverage', 'expenses', 'treatments?', 'procedures?', 'care', 'illness', 'healthcare', 'hospitali[sz]ation'];
// Closed whole values, from fact-verdict.js POSITIVE_TOKEN / NEGATIVE_TOKEN trimmed to whole values.
const POSITIVE_VALUES = ['covered', 'yes', 'available', 'included'];
const NEGATIVE_VALUES = ['not\\s+covered', 'no', 'not\\s+available', 'excluded'];
// Each topic's own label words (lead pin round 3b), closed and per key, read from the topic's display names: fact-verdict.js BOOL_TOPICS topic
// ("mental health treatment", "cashless treatment at non-network hospitals", "restoring the sum insured") and fact-answer-phrases.js labels
// ("Cashless at non-network hospitals", "Sum insured restored"). Multi-word entries are exact phrases.
const TOPIC_WORDS = Object.freeze({
  maternity_covered: [],
  day_care_covered: [],
  mental_health_covered: ['health'],
  restoration_available: ['of\\s+sum\\s+insured'],
  cashless_non_network: ['at\\s+non[\\s-]*network\\s+hospitals'],
});
const cellPattern = key => new RegExp(`^(?:${BOOL_COVER_STEMS[key].source})\\p{L}*(?:[\\s-]+(?:${[...FILLER, ...TOPIC_WORDS[key]].join('|')}))*[\\s-]*:\\s*(${[...NEGATIVE_VALUES, ...POSITIVE_VALUES].join('|')})\\s*\\.?\\s*$`, 'iu');
const CELLS = Object.freeze(Object.fromEntries(Object.keys(BOOL_COVER_STEMS).map(key => [key, cellPattern(key)])));
const NEGATIVE = new RegExp(`^(?:${NEGATIVE_VALUES.join('|')})$`, 'i');

/**
 * The reading a printed quote holds for a yes/no cover key: true (covered), false (not covered) or null (unclear, or the key is not a cover key).
 * Format characters (zero-width space, joiners, soft hyphen) are removed first, so "N\u200bA" is still unclear and "Co\u200bvered" reads as Covered.
 */
export function boolCellReading(factKey, quote) {
  const cell = CELLS[factKey];
  if (!cell || typeof quote !== 'string') return null;
  // The whole quote is one cell: "<label>: <one closed value>". A second label, a "|" column or any tail sits after the value, so it is unclear.
  const value = cell.exec(quote.normalize('NFKC').replace(/\p{Cf}/gu, '').trim());
  if (!value) return null;
  return !NEGATIVE.test(value[1].replace(/\s+/g, ' '));
}
