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
export function conditionNamedInQuestion(label, message) {
  const l = normalise(label); const m = normalise(message);
  return CONDITION_FAMILIES.some(([id, labelPattern]) => labelPattern.test(l) && CONDITION_STRICT_NAMES[id]?.test(m));
}
