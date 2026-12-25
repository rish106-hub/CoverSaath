import { RESIDUAL_FRAME, STOPWORDS } from './clause-answer.js';
import { FAMILY_RELATION_WORDS } from './chat-intent.js';
import { CONDITION_FAMILIES, CONDITION_STRICT_NAMES, messageNegated } from './condition-link.js';
import { CHRONIC_LEXICON } from './ped-unknown.js';
import { TREATMENT_CATEGORY } from './treatment-category.js';

// What a "from day one" question is about, and so whether a waiting period may answer it with a plain "No". Shared by the verdict (fact-verdict.js) and
// the value line (fact-answer-phrases.js), so the two never disagree. Pure and closed: fixed word lists, no model.
export const DAY_ONE_QUESTION = /\bday\s*(one|1)\b|\bfrom\s+the\s+(start|beginning|first\s+day)\b|\bimmediately\b|\bright\s+away\b|\bno\s+waiting\b/i;

// The subjects each waiting period covers, all from lists the code already holds. Left out on purpose: names that are also a body part or an injury (knee,
// joint, back, vein, skin, ligament, fracture, infection).
const NOT_ILLNESS_CATEGORIES = new Set(['orthopaedic', 'dermatology', 'cosmetic']);
const ILLNESS_FAMILIES = new Set(['hernia', 'piles', 'kidney_stone', 'gallbladder', 'prostate', 'uterus']);
const wholeWords = words => new RegExp(String.raw`\b(?:${words.join('|')})\b`);
// Conditions of a specific-disease wait, after the generic illness words (English and Hinglish).
const SPECIFIC = [
  /\billness|\bdisease|\bsick(?:ness(?:es)?)?\b|\bailment|\b(?:falls?|fell|fallen)\s+ill\b|\bb(?:ee|i)maa?r(?:i|iyan|iyon)?\b|\brog\b/,
  wholeWords(TREATMENT_CATEGORY.joint_replacement),
  ...CONDITION_FAMILIES.filter(([id]) => ILLNESS_FAMILIES.has(id)).map(([, label]) => label),
  ...Object.values(CONDITION_STRICT_NAMES),
  // Names that condition-link.js, listed-wait.js and chat-intent.js hold next to body parts, or do not export.
  /\bhysterectom|\btonsil|\badenoid|\bsinus|\bvaricose|\b(?:osteo)?arthrit|\bgout\b/,
];
const ILLNESS = [
  ...CHRONIC_LEXICON.map(([, pattern]) => pattern),
  ...SPECIFIC,
  wholeWords(Object.entries(TREATMENT_CATEGORY).filter(([category]) => !NOT_ILLNESS_CATEGORIES.has(category)).flatMap(([, words]) => words)),
  CONDITION_FAMILIES.find(([id]) => id === 'cholesterol')[1],
  /\bepilep|\bulcers?\b|\btumou?rs?\b/, // from story-focus.js, chat-intent.js and chat-router.js
];
// The pre-existing and maternity words are the topic words of chat-intent.js.
const SUBJECTS_OF_WAIT = Object.freeze({
  waiting_initial: [...ILLNESS, /\b(?:fever|pneumonia|jaundice|migraine|chikungunya|acidity|bukhar|piliya)\b/],
  waiting_specific: SPECIFIC,
  waiting_ped: [/\bpre-?\s?existing|\bped\b/, /\bhad\s+(?:it|this|that)\s+before\b|\bbefore\s+(?:buying|i\s+bought|taking)(?:\s+(?:the|this|my)\s+policy)?\b/, ...ILLNESS],
  waiting_maternity: [/\bmaternity|\bdelivery|\bpregnan|\bc-?\s?section|\bcaesarean|\bcesarean/],
});

const everyMatch = pattern => new RegExp(String.raw`(?:${pattern.source})\w*`, 'gi');
const DAY_ONE_WORDS = everyMatch(DAY_ONE_QUESTION);
const FAMILY_WORDS = new RegExp(String.raw`\b${FAMILY_RELATION_WORDS}\b`, 'gi');
// Everyday words that carry no subject, next to the shared lists.
const FRAME = new Set([...STOPWORDS, ...RESIDUAL_FRAME, 'treatment', 'hospitalisation', 'hospitalization', 'admitted', 'admission', 'surgery', 'operation', 'bill', 'bills', 'expenses',
  'condition', 'conditions', 'period', 'already', 'insured', 'ilaj', 'liye', 'milega', 'milegi', 'shuru']);
// Shared words that ask about more than the subject ("illness or any other hospitalisation", "treatment over and above illness") or put the insured
// person somewhere ("I was on a delivery").
const NOT_FRAME = ['than', 'other', 'above', 'over', 'and', 'or', 'also', 'every', 'include', 'included', 'includes', 'on', 'at', 'by'];
for (const word of NOT_FRAME) FRAME.delete(word);

/**
 * May this waiting period answer the day-one question with a plain "No"? Only when the whole question is a subject this wait covers plus frame words. Any
 * other word may be about an accident ("hernia from lifting a gas cylinder", "piles of bricks", "a bee sting"), a negation turns the question round, and no
 * subject at all may be about an accident too. A wrong "No" can stop a valid claim, so all of those get Depends.
 */
export function waitMayAnswerNo(factKey, question) {
  const asked = String(question ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').toLowerCase().replace(DAY_ONE_WORDS, ';');
  const rest = (SUBJECTS_OF_WAIT[factKey] ?? []).reduce((text, pattern) => text.replace(everyMatch(pattern), ';'), asked);
  return rest !== asked && !messageNegated(asked) && (rest.replace(FAMILY_WORDS, ' ').match(/[\p{L}\p{M}\p{N}]{2,}/gu) ?? []).every(word => FRAME.has(word));
}
