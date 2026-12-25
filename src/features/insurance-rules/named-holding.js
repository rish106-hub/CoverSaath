// Names the single held policy a question is about ("Star Health policy me co-pay hai kya?"), so that a household with
// several policies can be answered from that policy alone (#844). Pure: no storage, no model, no network. Narrowing hides
// the other policies from the answer, so every doubt returns null and the question keeps all holdings.
import { normalise } from '../insurer-detection/detect.js';
import { FILLER_WORDS, NEGATION_WORDS } from '../policy-record/question-form.js';
import { COMPARE_CUE, COMPARE_INSURER_PATTERNS, NAMED_INSURER_PATTERNS, isCompareShaped } from './chat-router.js';

const INSURER_MATCHERS = NAMED_INSURER_PATTERNS.map(pattern => new RegExp(`\\b(?:${pattern})\\b`, 'i'));

const ALL_HOLDINGS_CUES = ['both', 'each', 'all my', 'every', 'dono', 'donon', 'sabhi', 'har', 'my two', 'my policies', 'my plans'];
// WHY any negation anywhere, not only next to the name: "not my Star Health one" and "Star Health wala nahi" point away
// from the named policy, and telling which word is negated is not worth a wrong narrowing.
export const NEGATION_CUES = ['not', 'no', 'nahi', 'nahin', 'na', 'never', 'without', 'except', 'other than', 'besides', "doesn't", 'doesnt', 'dont', "don't",
  "isn't", 'isnt', "wasn't", 'wasnt', "aren't", 'arent', "can't", 'cant', "won't", 'wont', "didn't", 'didnt', 'nai'];
// #844 T5b round 5: an exception ("Star Health ke alawa", "apart from ...") or a comparison points at the other policies as surely as a negation does.
const OTHER_POLICY_CUES = ['unlike', 'other', 'others', 'another', 'else', 'rather', 'instead', 'apart', 'aside', 'alternative', 'sivaay', 'sivaye', 'siva', 'chhod', 'chhodke', 'chodkar', 'dusri', 'doosri', 'dusra', 'doosra',
  'than', 'versus', 'compared', 'whereas'];
const CANCELLING_CUES = [...ALL_HOLDINGS_CUES, ...NEGATION_CUES, ...NEGATION_WORDS.filter(word => !FILLER_WORDS.includes(word)), ...OTHER_POLICY_CUES].map(normalise);

// Both sides are already normalised, so padding with spaces gives a whole-word phrase match.
const holdsPhrase = (text, phrase) => phrase !== '' && ` ${text} `.includes(` ${phrase} `);
const normalisedName = value => (typeof value === 'string' ? normalise(value) : '');

// Words that say nothing about which policy is meant. Closed: a brand word ("Optima", "Zentiva") is never added here.
const GENERIC_PRODUCT_WORDS = new Set(['health', 'care', 'plus', 'shield', 'policy', 'plan', 'insurance', 'cover', 'family', 'floater']);
// The words of the listed insurer names, read from the pattern sources ("star\\s+health" gives star, health): an insurer word points at an insurer, not at a product.
const INSURER_WORDS = new Set(NAMED_INSURER_PATTERNS.flatMap(pattern => pattern.split(/\\s[*+]/)));

// #844 T5b: "my Star Health Zentiva policy" names one policy's insurer and another policy's product. A distinctive word of any other held product
// (not an insurer word, not a word of the named policy's own names, not generic) makes the target doubtful, so the question keeps all holdings.
function namesAnotherProduct({ question, named, holdingIds, names }) {
  const ownWords = new Set(`${normalisedName(names.get(named)?.productName)} ${normalisedName(names.get(named)?.insurerName)}`.split(' '));
  return holdingIds.some(id => id !== named && normalisedName(names.get(id)?.productName).split(' ')
    .some(word => word !== '' && !INSURER_WORDS.has(word) && !ownWords.has(word) && !GENERIC_PRODUCT_WORDS.has(word) && holdsPhrase(question, word)));
}

// Product words that are also everyday words: a name made only of these ("Care", "Maternity Plus") is a name only beside a policy noun or its insurer.
const ORDINARY_NAME_WORDS = new Set([...GENERIC_PRODUCT_WORDS, 'secure', 'gold', 'silver', 'platinum', 'diamond', 'active', 'activ', 'smart', 'super', 'supreme', 'elite', 'prime', 'premier', 'classic', 'basic', 'total', 'complete', 'first',
  'maternity', 'day', 'top', 'up', 'life', 'senior', 'young', 'star', 'my', 'mediclaim', 'protect', 'protection', 'safe', 'good', 'max', 'pro', 'one', 'individual', 'critical', 'illness', 'hospital', 'surgical']);
const POLICY_NOUN = '(?:policy|policies|plan|insurance|cover|coverage|mediclaim|wali|wala|wale)';
// The plain positive frames a name may stand in: what may come right before it, and right after it.
const FRAME_BEFORE = /(?:^|(?:^| )(?:in|under|of|with|by|on|for|does|do|will|is|can|has|kya|mein|me|and|so)) ?(?:(?:my|the|our|meri|mera|mere|hamari|hamara|apni) )?$/;
const FRAME_AFTER = new RegExp(`^(?:$| ${POLICY_NOUN}(?: |$)| (?:me|mein|main|m|covers?|pays?|have|has|includes?|provides?|gives?|allows?|says?)(?: |$)| (?:ke|ka|ki) (?:${POLICY_NOUN}|andar|under|tahat)(?: |$))`);

// One changed, missing, extra or swapped letter. Pure.
function nearMiss(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false;
  let start = 0;
  while (start < a.length && a[start] === b[start]) start += 1;
  const [x, y] = [a.slice(start), b.slice(start)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

// #844 T5b round 5: "Zentiva Secre" with Zentiva and Zentiva Secure held may mean either, so a near-miss of another held product's word keeps all holdings.
const nearsAnotherProduct = ({ question, named, holdingIds, names }) => {
  const own = `${normalisedName(names.get(named)?.productName)} ${normalisedName(names.get(named)?.insurerName)}`.split(' ');
  const others = holdingIds.filter(id => id !== named).flatMap(id => normalisedName(names.get(id)?.productName).split(' ')).filter(word => !own.includes(word));
  return question.split(' ').some(word => !own.includes(word) && !FILLER_WORDS.includes(word) && others.some(other => nearMiss(word, other)));
};

// Whether the policy's name stands in one plain positive frame, every time it is written. Its insurer and product side by side are one name.
function framed({ question, entry }) {
  const product = normalisedName(entry?.productName);
  const insurers = INSURER_MATCHERS.filter(matcher => matcher.test(normalisedName(entry?.insurerName))).map(matcher => matcher.source.replace(/^\\b|\\b$/g, ''));
  const name = [product, ...insurers].filter(Boolean).sort((a, b) => b.length - a.length).join('|');
  if (name === '') return false;
  const spans = [...question.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])(?:${name})(?: (?:${name}))*(?![\\p{L}\\p{N}])`, 'gu'))];
  return spans.length > 0 && spans.every((span) => {
    const after = question.slice(span.index + span[0].length);
    const ordinary = span[0] === product && product.split(' ').every(word => ORDINARY_NAME_WORDS.has(word));
    return FRAME_BEFORE.test(question.slice(0, span.index)) && FRAME_AFTER.test(after) && (!ordinary || new RegExp(`^ ${POLICY_NOUN}(?: |$)`).test(after) && !/^ cover(?: |$)/.test(after));
  });
}

// Topic words a compare question may name. Copied from TOPIC_WORDS in topic-core.js (not exported there); a test locks the copy.
// 'ped' is the one word added here: "shorter PED waiting" is a compare the household must be able to ask.
export const COMPARE_TOPIC_WORDS = Object.freeze([
  'cosmetic', 'cosmetics', 'aesthetic', 'plastic surgery', 'plastic sargery', 'कॉस्मेटिक', 'कास्मेटिक', 'कॉस्मेटिक्स',
  'प्लास्टिक सर्जरी', 'કોસ્મેટિક', 'પ્લાસ્ટિક સર્જરી', 'காஸ்மெடிக்', 'ஒப்பனை', 'பிளாஸ்டிக் சர்ஜரி', 'பிளாஸ்டிக் அறுவை', 'కాస్మెటిక్',
  'ప్లాస్టిక్ సర్జరీ', 'কসমেটিক', 'প্লাস্টিক সার্জারি', 'maternity', 'pregnancy', 'pregnant', 'delivery', 'childbirth',
  'garbhavastha', 'prasav', 'caesarean', 'cesarean', 'csection', 'c section', 'मैटरनिटी', 'प्रेग्नेंसी',
  'प्रेग्नेंट', 'गर्भावस्था', 'गर्भवती', 'प्रसव', 'प्रसूति', 'डिलीवरी', 'મેટરનિટી', 'પ્રેગ્નન્સી',
  'ગર્ભાવસ્થા', 'પ્રસૂતિ', 'ડિલિવરી', 'மெட்டர்னிட்டி', 'மகப்பேறு', 'கர்ப்பம்', 'பிரசவம்', 'டெலிவரி',
  'మెటర్నిటీ', 'ప్రసూతి', 'గర్భం', 'గర్భధారణ', 'ప్రసవం', 'డెలివరీ', 'ম্যাটারনিটি', 'প্রেগন্যান্সি',
  'গর্ভাবস্থা', 'গর্ভবতী', 'প্রসব', 'ডেলিভারি', 'ayurveda', 'ayurvedic', 'ayurvedik', 'आयुर्वेद',
  'आयुर्वेदिक', 'આયુર્વેદ', 'આયુર્વેદિક', 'ஆயுர்வேதம்', 'ஆயுர்வேத', 'ఆయుర్వేద', 'ఆయుర్వేదం', 'আয়ুর্বেদ',
  'আয়ুর্বেদিক', 'homeopathy', 'homeopathic', 'homoeopathy', 'homoeopathic', 'होम्योपैथी', 'होम्योपैथिक', 'होमियोपैथी',
  'હોમિયોપેથી', 'ஹோமியோபதி', 'హోమియోపతి', 'হোমিওপ্যাথি', 'ayush', 'unani', 'siddha', 'naturopathy',
  'आयुष', 'यूनानी', 'सिद्ध', 'नेचुरोपैथी', 'આયુષ', 'યુનાની', 'ஆயுஷ்', 'சித்தா',
  'யுனானி', 'ఆయుష్', 'యునాని', 'సిద్ధ', 'আয়ুষ', 'ইউনানি', 'সিদ্ধ',
  'ped',
]);
const TOPIC = `(?:${COMPARE_TOPIC_WORDS.map(normalise).join('|')})`;
const NEGATIONS = NEGATION_CUES.map(normalise);

// The only whole questions that may lift the other-insurer decline. X and Y are the two policy slots, TOPIC a topic word.
// WHY whole-question shapes and not a list of bad words: a second ask riding on a compare ("..., should my mother see a doctor?") or an
// insurer we do not list must break the match, and no deny-list covers every such wording.
// TAIL is the optional "for <topic>" ending.
const COMPARE_SHAPES = [
  'compare X (?:and|with|vs) YTAIL',
  'X vs YTAIL',
  'which is better X or YTAIL',
  'X or Y which is betterTAIL',
  'X (?:aur|ya) Y (?:mein|me) (?:kaun|kya) (?:better|accha|achha)(?: hai)?TAIL',
  'is X better than YTAIL',
  'compare X and Y TOPIC cover(?: for me)?',
  'does X have a (?:shorter|longer) TOPIC (?:waiting(?: period)?|wait) than Y',
];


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
  if (hits.size !== 1) return null;
  const [named] = hits;
  // #844 T5b round 5: only a plain positive frame narrows ("in my X policy", "does X cover", "X policy me"); a name anywhere else keeps all holdings.
  if (!framed({ question, entry: names.get(named) })) return null;
  return namesAnotherProduct({ question, named, holdingIds, names }) || nearsAnotherProduct({ question, named, holdingIds, names }) ? null : named;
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

// "ported from Acko to HDFC ERGO" names a past insurer, not a compared one. Only this closed move-from form is dropped; a second mention still counts.
const MOVED_FROM = new RegExp(`\\b(?:ported|porting|moved|moving|switched|switching|shifted|shifting|changed)\\s+(?:over\\s+)?from\\s+(?:my\\s+)?(?:${COMPARE_INSURER_PATTERNS.join('|')})\\b`, 'gi');

const comparedText = (message, held) => {
  let question = normalise(message).replace(MOVED_FROM, ' ');
  // Held plan names go first, so a word inside one ("Care" in a plan name) is never read as an insurer.
  for (const product of [...held.products].sort((a, b) => b.length - a.length)) question = ` ${question} `.split(` ${product} `).join(' ').trim();
  return question;
};

/** Listed insurers a compare message names that the household does not hold; [] when it names none or is not compare-shaped. */
export function unheldComparedInsurers({ message, held }) {
  if (!held) return [];
  const raw = String(message ?? '').normalize('NFKC');
  if (!isCompareShaped(raw)) return [];
  const question = comparedText(raw, held);
  return COMPARE_INSURER_MATCHERS.filter(matcher => matcher.test(question) && !held.insurers.some(insurer => matcher.test(insurer)))
    .map(matcher => matcher.source);
}

/** Whether a message is worth loading held names for: compare-shaped and naming a listed insurer. Pure text check, no names. */
export function mayNameComparedInsurer(message) {
  const raw = String(message ?? '').normalize('NFKC');
  if (!isCompareShaped(raw)) return false;
  const question = normalise(raw);
  return COMPARE_INSURER_MATCHERS.some(matcher => matcher.test(question));
}

// The message with the two compared names removed, when the whole message is a closed compare of two different policies this household
// holds; else null. The caller re-runs its declines on the returned text.
export function heldCompareText({ message, names }) {
  const question = normalise(message);
  if (NEGATIONS.some(cue => holdsPhrase(question, cue))) return null;

  const holdings = [...names.values()].map(plan => ({ product: normalisedName(plan?.productName), insurer: normalisedName(plan?.insurerName) }));
  const heldInsurers = NAMED_INSURER_PATTERNS.filter((_, index) => holdings.some(holding => INSURER_MATCHERS[index].test(holding.insurer)));
  const heldNames = [...holdings.map(holding => holding.product).filter(Boolean), ...heldInsurers];
  if (heldNames.length === 0) return null;
  const name = `(?:${heldNames.join('|')})`;
  const slotPattern = group => `(?:my (?<${group}Own>${name}) (?:policy|plan)|(?<${group}>${name}))`;

  // A name that fits two holdings (same insurer twice) does not say which policy is meant.
  const holderOf = named => {
    let holders = holdings.filter(holding => holding.product === named);
    if (holders.length === 0) {
      holders = holdings.filter(holding => INSURER_MATCHERS.some(matcher => matcher.test(named) && matcher.test(holding.insurer)));
    }
    return holders.length === 1 ? holders[0] : null;
  };

  for (const shape of COMPARE_SHAPES) {
    const source = shape.replace('X', slotPattern('x')).replace('Y', slotPattern('y')).replace('TAIL', `(?: for ${TOPIC})?`).replace('TOPIC', TOPIC);
    const found = new RegExp(`^${source}$`).exec(question);
    if (!found) continue;
    const first = found.groups.xOwn ?? found.groups.x;
    const second = found.groups.yOwn ?? found.groups.y;
    const left = holderOf(first);
    const right = holderOf(second);
    if (!left || !right || left === right) return null;
    return question.replace(first, ' ').replace(second, ' ');
  }
  return null;
}
