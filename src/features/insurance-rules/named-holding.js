// Names the single held policy a question is about ("Star Health policy me co-pay hai kya?"), so that a household with
// several policies can be answered from that policy alone (#844). Pure: no storage, no model, no network. Narrowing hides
// the other policies from the answer, so every doubt returns null and the question keeps all holdings.
import { normalise } from '../insurer-detection/detect.js';
import { COMPARE_CUE, COMPARE_INSURER_PATTERNS, NAMED_INSURER_PATTERNS, isCompareShaped } from './chat-router.js';

const INSURER_MATCHERS = NAMED_INSURER_PATTERNS.map(pattern => new RegExp(`\\b(?:${pattern})\\b`, 'i'));

const ALL_HOLDINGS_CUES = ['both', 'each', 'all my', 'every', 'dono', 'donon', 'sabhi', 'har', 'my two', 'my policies', 'my plans'];
// WHY any negation anywhere, not only next to the name: "not my Star Health one" and "Star Health wala nahi" point away
// from the named policy, and telling which word is negated is not worth a wrong narrowing.
export const NEGATION_CUES = ['not', 'no', 'nahi', 'nahin', 'na', 'never', 'without', 'except', 'other than', 'besides', "doesn't", 'doesnt', 'dont', "don't",
  "isn't", 'isnt', "wasn't", 'wasnt', "aren't", 'arent', "can't", 'cant', "won't", 'wont', "didn't", 'didnt', 'nai'];
const CANCELLING_CUES = [...ALL_HOLDINGS_CUES, ...NEGATION_CUES].map(normalise);

// Both sides are already normalised, so padding with spaces gives a whole-word phrase match.
const holdsPhrase = (text, phrase) => phrase !== '' && ` ${text} `.includes(` ${phrase} `);
const normalisedName = value => (typeof value === 'string' ? normalise(value) : '');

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


// WHY only for one-word names: "day care" or "home care" in a question is the treatment, not the plan called Day, Home or Care.
const EVERYDAY_PHRASES = /\b(?:day|home|health|intensive|critical|medical|nursing|palliative) care\b|\blife (?:support|saving|threatening)\b|\bend of life\b|\bcover(?:ed|age)? for life\b/gu;
const withoutEverydayPhrases = question => question.replace(EVERYDAY_PHRASES, ' ').replace(/\s+/g, ' ').trim();

/** `skipEveryday` (KNO-353): the household has an ended policy, so an everyday phrase must not narrow the question to one plan. */
export function namedHolding({ message, holdingIds, names, skipEveryday = false }) {
  if (holdingIds.length < 2) return null;
  const question = normalise(message);
  if (COMPARE_CUE.test(question) || CANCELLING_CUES.some(cue => holdsPhrase(question, cue))) return null;

  const plain = skipEveryday ? withoutEverydayPhrases(question) : question;
  const hits = new Set(holdingIds.filter((id) => {
    const name = names.get(id)?.productName;
    return holdsPhrase(isOneWordName(name) ? plain : question, normalisedName(name));
  }));
  for (const matcher of INSURER_MATCHERS.filter(candidate => candidate.test(question))) {
    const holders = holdingIds.filter(id => matcher.test(normalisedName(names.get(id)?.insurerName)));
    // An insurer the household does not hold makes this a question about more than the held policy.
    if (holders.length === 0) return null;
    for (const id of holders) hits.add(id);
  }
  return hits.size === 1 ? [...hits][0] : null;
}

/** True for a plan name of one word: "Care" and "Shield" are also everyday words. */
export const isOneWordName = value => normalisedName(value) !== '' && !normalisedName(value).includes(' ');
// Such a name counts only in these closed forms: "my Care policy", "Care's sum insured", "the sum insured of Care", "under Care", "Care ka premium".
// Every form fixes the word before the name or what follows it, so "day care", "end of life" and "the care at home" name no plan. A miss is safe: the answer names the policy it used.
const OWNER_WORD = '(?:my|our|your|the|this|that|in|under|old|mera|meri|mere)';
const LEAD_WORD = '(?:my|our|the|mera|meri|mere|is|are|was|what|whats|does|did|and|or|aur|ya|kya|show|tell me)';
const TERM_WORD = '(?:sum insured|premium|cover|coverage|limit|period|wait|amount|value|rent|co pay|copay|bonus|benefits|terms|details)';
const NAME_ENDS = '(?= (?:for|or|and|hai|mein|me|what|is)\\b| *$)';
const escaped = name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const oneWordNameUse = (product, flags) => {
  const name = escaped(product);
  return new RegExp([
    `(?:^|\\b${OWNER_WORD} )${name} (?=(?:policy|plan)\\b)`,
    `(?:^|\\b${LEAD_WORD} )${name} (?:s|ka|ki|ke) (?=\\p{L})`,
    `^${name} (?=${TERM_WORD}\\b)`,
    `\\b${TERM_WORD} (?:of|in|on|under|for) ${name}${NAME_ENDS}`,
    `\\b(?:covered|cover|included|insured|paid|payable|available|limit|premium|there) (?:in|under) ${name}${NAME_ENDS}`,
  ].join('|'), flags);
};
const namesProduct = (question, product) => (isOneWordName(product) ? oneWordNameUse(product, 'u').test(withoutEverydayPhrases(question)) : holdsPhrase(question, product));

/**
 * The `candidates` a text names by product or insurer (KNO-353). WHY a name that also fits one of `others` does not count: after a renewal
 * with the same insurer, the insurer's name points at the running policy.
 */
export function holdingsNamedApart({ text, candidates, others, names }) {
  const planOf = id => ({ product: normalisedName(names.get(id)?.productName), insurer: normalisedName(names.get(id)?.insurerName) });
  const rest = others.map(planOf);
  // The other policies' product names go first, so an insurer's word inside one is not read as that insurer.
  const products = rest.map(plan => plan.product).filter(Boolean).sort((a, b) => b.length - a.length);
  const question = normalise(text);
  const withoutOthers = products.reduce((left, product) => ` ${left} `.split(` ${product} `).join(' ').trim(), question);
  return candidates.filter((id) => {
    const { product, insurer } = planOf(id);
    if (namesProduct(question, product) && !products.some(other => holdsPhrase(other, product))) return true;
    if (insurer === '') return false;
    if (holdsPhrase(withoutOthers, insurer) && !rest.some(plan => plan.insurer === insurer)) return true;
    return INSURER_MATCHERS.some(matcher => matcher.test(withoutOthers) && matcher.test(insurer) && !rest.some(plan => matcher.test(plan.insurer)));
  });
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

const COMPARE_WORDS = /\b(?:compare|compared|comparing|comparison|versus|vs|difference|between|(?:new|current|both)(?= (?:policy|policies|plans?)\b))\b/gu;
/** The search words of a question over several policies, one of them ended (KNO-353), without the held plan and insurer names and the compare words: they say which policy, no wording prints them beside the term. */
export function withoutPolicyNames({ text, holdingIds, names }) {
  const plans = holdingIds.map(id => ({ product: normalisedName(names.get(id)?.productName), insurer: normalisedName(names.get(id)?.insurerName) }));
  let left = normalise(text);
  // "in Care and Shield": once one one-word name is meant as a plan, the held names joined to it are too.
  const oneWord = plans.map(plan => plan.product).filter(isOneWordName);
  const meant = oneWord.filter(product => namesProduct(left, product));
  const anyName = `(?:${oneWord.map(escaped).join('|')})`;
  if (meant.length > 0) left = left.replace(new RegExp(`(?<![\\p{L}\\p{N}])${anyName}(?: (?:and|or|aur|ya) ${anyName})+(?: (?:s|ka|ki|ke))?(?![\\p{L}\\p{N}])`, 'gu'), hit => (hit.split(' ').some(word => meant.includes(word)) ? ' ' : hit));
  for (const product of plans.map(plan => plan.product).filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (isOneWordName(product)) left = left.replace(oneWordNameUse(product, 'gu'), (hit) => { const before = hit.slice(0, hit.lastIndexOf(product)); return new RegExp(`^${OWNER_WORD} $`).test(before) ? ' ' : `${before} `; });
    else left = ` ${left} `.split(` ${product} `).join(' ').trim();
  }
  for (const { insurer } of plans.filter(plan => plan.insurer !== '')) {
    left = ` ${left} `.split(` ${insurer} `).join(' ').trim();
    for (const matcher of INSURER_MATCHERS.filter(item => item.test(insurer))) left = left.replace(new RegExp(matcher.source, 'gi'), ' ');
  }
  left = left.replace(COMPARE_WORDS, ' ').replace(/\s+/g, ' ').trim();
  return left === normalise(text) || left === '' ? text : left;
}
