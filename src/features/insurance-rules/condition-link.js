// Condition link: decides whether a free-text declared condition (for example "cataract") relates to the words of a question ("mum eye operation").
// Why it exists: the PED context only linked a free-text condition when every 4+ letter word of its label appeared in the question, so
// "maa ki aankh ka operation" never reached the pre-existing disease block of a member who declared cataract.
// Closed list of families: a label matches a family, and the question must hold one of that family's related words. Nothing outside the list links.
// Fail-safe: a link only adds the PED block, which can lower a Yes to Depends and never produces a verdict. Pure matching, no I/O, no model call.

const normalise = text => String(text ?? '').normalize('NFKC').toLowerCase();

// [familyId, labelPattern, questionPattern]. Whole-word starts only, so "backpack" and "hearty" do not link.
export const CONDITION_FAMILIES = Object.freeze([
  ['eye', /\bcataract|\bmotiyabind|\bglaucoma/, /\bcataract|\bmotiyabind|\bglaucoma|\beyes?\b|\baankh|\bankh\b|\blens\b|\biol\b|\bvision\b|\bphaco\w*/],
  ['cholesterol', /\bcholesterol|\bhyperlipid\w*|\bdyslipid\w*|\blipid|\btriglycerid/, /\bcholesterol|\blipid|\bheart\b|\bcardiac\b|\bstent|\bangioplast\w*|\bbypass\b|\bcabg\b|\bangiogra\w*|\bchest\s+pain|\bdil\b|\bstroke\b|\bstatin/],
  ['spine', /\bpivd\b|\bintervertebral|\bprolaps\w*\s+(?:intervertebral\s+)?disc|\bherniat\w*\s+disc|\bdisc\s+herniat\w*|\bsciatica|\bslip(?:ped)?\s*disc|\bdisc\s+(?:prolapse|bulge)|\bspondyl\w*|\bback\s*pain|\bspine|\bspinal|\blumbar|\bcervical/, /\bsciatica|\bspine|\bspinal|\bback\b|\bdisc\b|\bkamar\b|\bslip|\blumbar|\bcervical|\bspondyl|\bneck\b/],
  ['joint', /\barthrit\w*|\bosteoarthrit\w*|\bknee|\bjoint|\bgout/, /\bknee|\bjoint|\barthrit|\bghut\w*|\breplacement\b|\bgout/],
  ['hernia', /\bhernia/, /\bhernia/],
  ['piles', /\bpiles\b|\bhaemorrhoid|\bhemorrhoid|\bfissure|\bfistula/, /\bpiles\b|\bhaemorrhoid|\bhemorrhoid|\bfissure|\bfistula|\bbawaseer/],
  ['kidney_stone', /\bkidney\s*stones?|\brenal\s*(?:stone|calcul)|\bpathri/, /\bstones?\b|\bpathri|\bcalcul|\blithotrip/],
  ['gallbladder', /\bgall\s*(?:stone|bladder)|\bcholecyst/, /\bgall|\bcholecyst|\bpathri|\bstones?\b/],
  ['prostate', /\bprostat|\bbph\b/, /\bprostat|\bbph\b|\burine|\burinary/],
  ['uterus', /\bfibroid|\buter\w*|\bpcod\b|\bpcos\b|\bendometrio/, /\bfibroid|\buter\w*|\bhysterect\w*|\bbachedani|\bpcod\b|\bpcos\b|\bendometrio/],
  ['varicose', /\bvaricose|\bvein/, /\bvaricose|\bvein|\bnas\b/],
  ['ent', /\bsinus|\btonsil|\badenoid|\bseptum/, /\bsinus|\btonsil|\badenoid|\bseptum|\bnose\b|\bnaak/],
]);

/** True when some family's label pattern matches the declared label and the same family's question pattern matches the message. */
export function conditionLinkedToQuestion(label, message) {
  const lowerLabel = normalise(label);
  const lowerMessage = normalise(message);
  return CONDITION_FAMILIES.some(([, labelPattern, questionPattern]) => labelPattern.test(lowerLabel) && questionPattern.test(lowerMessage));
}

// Strict names: the question names the condition itself (not a body part or symptom). Only these may back a PED "No" lead.
export const CONDITION_STRICT_NAMES = Object.freeze({
  eye: /\bcataract|\bmotiyabind|\bglaucoma/,
  spine: /\bslip(?:ped)?\s*-?\s*discs?\b|\bpivd\b|\bintervertebral|\bprolaps\w*\s+(?:intervertebral\s+)?disc|\bdisc\s+(?:prolapse|bulge|herniat\w*)|\bherniat\w*\s+disc|\bsciatica|\bspondyl\w*/,
});
// Review R4: a negated mention ("it is not slip disc", "slip disc nahi hai") must never back a No lead for the declared condition.
const NEGATION_BEFORE = new Set(['not', 'no', "isn't", 'isnt', 'nahi', 'nahin', 'nhi', 'na']);
const NEGATION_AFTER = new Set(['nahi', 'nahin', 'nhi']);
const NEGATION_WINDOW = 3;
const wordTokens = text => text.split(/[^\p{L}\p{N}'\u2019]+/u).filter(Boolean);

function tokensAroundAreNegated(message, index, length) {
  const before = wordTokens(message.slice(0, index)).slice(-NEGATION_WINDOW);
  const after = wordTokens(message.slice(index + length)).slice(0, NEGATION_WINDOW);
  return before.some(token => NEGATION_BEFORE.has(token)) || after.some(token => NEGATION_AFTER.has(token));
}

function strictNameIsNegated(message, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  for (const found of message.matchAll(new RegExp(pattern.source, flags))) {
    if (!tokensAroundAreNegated(message, found.index, found[0].length)) return false;
  }
  return true;
}

/**
 * True when the question mentions the declared condition label only in negated form ("it is not slip disc", "slip disc nahi hai").
 * Occurrences of the whole label are checked (spaces or hyphens between its words); with none, occurrences of the label's first word of 4+ letters.
 * Every occurrence must be negated; no occurrence at all is not "negated".
 */
export function mentionNegated(label, message) {
  const l = normalise(label); const m = normalise(message);
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const looseWords = words => new RegExp(words.map(escape).join('[\\s-]+'), 'gu');
  const labelWords = wordTokens(l);
  let occurrences = labelWords.length > 0 ? [...m.matchAll(looseWords(labelWords))] : [];
  if (occurrences.length === 0) {
    const first = labelWords.find(word => word.length >= 4);
    occurrences = first ? [...m.matchAll(looseWords([first]))] : [];
  }
  return occurrences.length > 0 && occurrences.every(found => tokensAroundAreNegated(m, found.index, found[0].length));
}

// Review round 2 (fail safe): any negation word anywhere in the question cancels a strict PED match. Cautious misses are accepted in writing; a wrong No is not.
export const MESSAGE_NEGATION_WORDS = new Set(['not', 'no', 'never', 'without', 'nor', 'none', 'isnt', 'doesnt', 'dont', 'didnt', 'hasnt', 'havent', 'hadnt', 'wasnt', 'werent', 'arent', 'cant', 'cannot', 'wont', 'unrelated', 'nahi', 'nahin', 'nhi', 'na', 'mat', 'bina']);
export function messageNegated(message) {
  const text = normalise(message).replace(/\bno[\s-]*claims?\b/g, ' ');
  return wordTokens(text).some(token => MESSAGE_NEGATION_WORDS.has(token.replace(/['\u2019]/g, '')));
}

export function conditionNamedInQuestion(label, message) {
  if (messageNegated(message)) return false;
  const l = normalise(label); const m = normalise(message);
  return CONDITION_FAMILIES.some(([id, labelPattern]) => {
    const strict = CONDITION_STRICT_NAMES[id];
    return labelPattern.test(l) && strict?.test(m) && !strictNameIsNegated(m, strict);
  });
}
