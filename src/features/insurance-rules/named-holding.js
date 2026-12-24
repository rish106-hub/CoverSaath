// Names the single held policy a question is about ("Star Health policy me co-pay hai kya?"), so that a household with
// several policies can be answered from that policy alone (#844). Pure: no storage, no model, no network. Narrowing hides
// the other policies from the answer, so every doubt returns null and the question keeps all holdings.
import { normalise } from '../insurer-detection/detect.js';
import { COMPARE_CUE, NAMED_INSURER_PATTERNS } from './chat-router.js';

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
