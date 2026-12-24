// Names the single held policy a question is about ("Star Health policy me co-pay hai kya?"), so that a household with
// several policies can be answered from that policy alone (#844). Pure: no storage, no model, no network. Narrowing hides
// the other policies from the answer, so every doubt returns null and the question keeps all holdings.
import { normalise } from '../insurer-detection/detect.js';
import { COMPARE_CUE, COMPARE_INSURER_PATTERNS, COMPARE_SHAPE, NAMED_INSURER_PATTERNS } from './chat-router.js';

const INSURER_MATCHERS = NAMED_INSURER_PATTERNS.map(pattern => new RegExp(`\\b(?:${pattern})\\b`, 'i'));

const ALL_HOLDINGS_CUES = ['both', 'each', 'all my', 'every', 'dono', 'donon', 'sabhi', 'har', 'my two', 'my policies', 'my plans'];
// WHY any negation anywhere, not only next to the name: "not my Star Health one" and "Star Health wala nahi" point away
// from the named policy, and telling which word is negated is not worth a wrong narrowing.
const NEGATION_CUES = ['not', 'no', 'nahi', 'nahin', 'na', 'never', 'without', 'except', 'other than', 'besides', "doesn't", 'doesnt', 'dont', "don't",
  "isn't", 'isnt', "wasn't", 'wasnt', "aren't", 'arent', "can't", 'cant', "won't", 'wont', "didn't", 'didnt', 'nai'];
const CANCELLING_CUES = [...ALL_HOLDINGS_CUES, ...NEGATION_CUES].map(normalise);

// Both sides are already normalised, so padding with spaces gives a whole-word phrase match.
const holdsPhrase = (text, phrase) => phrase !== '' && ` ${text} `.includes(` ${phrase} `);
const normalisedName = value => (typeof value === 'string' ? normalise(value) : '');

export function namedHolding({ message, holdingIds, names }) {
  if (holdingIds.length < 2) return null;
  const question = normalise(message);
  if (COMPARE_CUE.test(question) || CANCELLING_CUES.some(cue => holdsPhrase(question, cue))) return null;

  const hits = new Set(holdingIds.filter(id => holdsPhrase(question, normalisedName(names.get(id)?.productName))));
  for (const matcher of INSURER_MATCHERS.filter(candidate => candidate.test(question))) {
    const holders = holdingIds.filter(id => matcher.test(normalisedName(names.get(id)?.insurerName)));
    // An insurer the household does not hold makes this a question about more than the held policy.
    if (holders.length === 0) return null;
    for (const id of holders) hits.add(id);
  }
  return hits.size === 1 ? [...hits][0] : null;
}

// A8: held-aware insurer check for compare questions. A compare that names an insurer the household does not hold is declined like today's
// other-insurer compare; an insurer the household holds is never "other". Pure: the caller loads the names.
const COMPARE_INSURER_MATCHERS = COMPARE_INSURER_PATTERNS.map(pattern => new RegExp(`\\b(?:${pattern})\\b`, 'i'));

/**
 * The household's held insurer and plan names, normalised, or null when any holding's insurer is unknown (no link, no pack, a failed read).
 * WHY null and not "nothing held": an unknown name must never turn the person's own insurer into another insurer; null keeps today's checks.
 */
export function heldCompareNames({ holdingIds, names }) {
  if (!Array.isArray(holdingIds) || holdingIds.length === 0 || !(names instanceof Map)) return null;
  const insurers = [];
  const products = [];
  for (const id of holdingIds) {
    const insurer = normalisedName(names.get(id)?.insurerName);
    if (insurer === '') return null;
    insurers.push(insurer);
    const product = normalisedName(names.get(id)?.productName);
    if (product !== '') products.push(product);
  }
  return { insurers, products };
}

const comparedText = (message, held) => {
  let question = normalise(message);
  // Held plan names go first, so a word inside one ("Care" in a plan name) is never read as an insurer.
  for (const product of [...held.products].sort((a, b) => b.length - a.length)) question = ` ${question} `.split(` ${product} `).join(' ').trim();
  return question;
};

/** Listed insurers a compare message names that the household does not hold; [] when it names none or is not compare-shaped. */
export function unheldComparedInsurers({ message, held }) {
  if (!held) return [];
  const raw = String(message ?? '').normalize('NFKC');
  if (!COMPARE_SHAPE.test(raw) && !COMPARE_CUE.test(raw)) return [];
  const question = comparedText(raw, held);
  return COMPARE_INSURER_MATCHERS.filter(matcher => matcher.test(question) && !held.insurers.some(insurer => matcher.test(insurer)))
    .map(matcher => matcher.source);
}

/** True when a message names at least one listed insurer and every one it names is held (today's other-insurer decline does not apply). */
export function onlyHeldInsurersNamed({ message, held }) {
  if (!held) return false;
  const question = comparedText(String(message ?? '').normalize('NFKC'), held);
  const named = COMPARE_INSURER_MATCHERS.filter(matcher => matcher.test(question));
  return named.length > 0 && named.every(matcher => held.insurers.some(insurer => matcher.test(insurer)));
}

/** Whether a message is worth loading held names for: compare-shaped and naming a listed insurer. Pure text check, no names. */
export function mayNameComparedInsurer(message) {
  const raw = String(message ?? '').normalize('NFKC');
  if (!COMPARE_SHAPE.test(raw) && !COMPARE_CUE.test(raw)) return false;
  const question = normalise(raw);
  return COMPARE_INSURER_MATCHERS.some(matcher => matcher.test(question));
}

/** The message with every listed insurer name removed, for re-running today's checks once all named insurers are held. */
export function heldInsurersRemoved({ message }) {
  return COMPARE_INSURER_PATTERNS.reduce((text, pattern) => text.replace(new RegExp(`\\b(?:${pattern})\\b`, 'gi'), ' '), String(message ?? '').normalize('NFKC'));
}
