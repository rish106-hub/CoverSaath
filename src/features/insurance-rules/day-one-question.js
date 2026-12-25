import { contentTerms, RESIDUAL_FRAME, WEAK } from './clause-answer.js';
import { FAMILY_RELATION_WORDS } from './chat-intent.js';
import { TREATMENT_CATEGORY } from './treatment-category.js';
import { CONDITION_FAMILIES, CONDITION_STRICT_NAMES } from './condition-link.js';
import { chronicConditionIdsIn } from './ped-unknown.js';

// What a "from day one" question is about, and so whether a waiting period may answer it with a plain "No". Shared by the verdict (fact-verdict.js) and
// the value line (fact-answer-phrases.js), so the two never disagree. Pure and closed: fixed word lists, no model.
export const DAY_ONE_QUESTION = /\bday\s*(one|1)\b|\bfrom\s+the\s+(start|beginning|first\s+day)\b|\bimmediately\b|\bright\s+away\b|\bno\s+waiting\b/i;

const clean = question => String(question ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').toLowerCase();

// The accident test. A waiting period for illness never backs a "No" to an accident question, so any
// accident word anywhere in the question cancels the "No": also when the question names an illness as well, negates the accident, or names a "Personal
// Accident" product. That is the fail-safe side, and a missed word is caught by waitMayAnswerNo below. Closed shapes only: an everyday or illness reading of a
// word ("slipped disc", "hair fall", "fall ill", "a fall in platelets", "heart burn", "bp gir gaya") is not an accident and keeps today's answer.
const ACCIDENT_WORDS = Object.freeze([
  // The words as first listed, then their common misspellings.
  /\baccident|\binjur|\bfracture|\bemergenc/,
  /\ba(?:cc?|ks|x)[aeiou]?d[aeiou]?nt|\baccid[ea]|\bacciednt|\binjr|\binjer(?:y|ies|ed)|\binury|\bfract(?:ur|er)|\bfrac?t?ure|\bfratcure|\bemerg[ea]n|\bemrgenc/,
  // Falls and slips.
  /\b(?:a|an|the|my|his|her|bad|sudden|after|from|by)\s+fall(?:ing)?\b(?!\s+(?:ill|sick|asleep|(?:in|of)\s+(?:\w+\s+){0,2}(?:pressure|bp|sugar|platelets?|counts?|levels?|oxygen|ha?emoglobin|weight)))/,
  /\b(?:fell|falls?|fallen|falling)\s+(?:down|off|over|from(?!\s+(?:the\s+)?(?:day|start|first|beginning)\b))\b/,
  /\bfell\b(?!\s+(?:ill|sick|unwell|asleep|unconscious|pregnant|within|under|due|short|in\s+love)\b)|\btripp(?:ed|ing)\b|\bskidd?|\btoppled\b|\boverturned\b/,
  /\bslipp?(?:ed|ing|s)?\b(?!\s+dis[ck])\s+(?:and|on|in|from|down|off|at)\b/,
  // Broken bones, road and other sudden harm.
  /\bbr(?:oken?|eaks?|eaking)\s+(?:\w+\s+){0,2}(?:bones?|legs?|arms?|hands?|hips?|wrists?|ankles?|fingers?|nose|ribs?|jaw|collarbone|tooth|teeth|knees?|foot|feet|toes?|elbows?|shoulders?|skull|neck|back|spine)\b/,
  /\bcrash|\bcollision|\bcollid|\bmishap|\brun\s+over\s+by\b|\bknocked\s+down\b|\bhit\s+by\s+(?!(?:an?\s+|the\s+|my\s+)?(?:\w+\s+)?(?:heart|cardiac|stroke|brain|virus|viral|fever|flu|cold|disease|illness|sickness|infection|covid|corona|dengue|malaria|typhoid|cancer|migraine|pneumonia|seizure|attack)\b)|\bsprain|\bdislocat|\bconcussion|\belectrocut|\belectric\s+shock|\bdrown|\bscald|\b(?:get|gets|got|getting|was|am|is|are|been)\s+(?:\w+\s+)?hurt\b|\bcuts?\s+from\b|\bcut\s+(?:my|his|her)\s+(?:\w+\s+)?(?:hand|finger|thumb|wrist|leg|foot|arm|head|face)\b|\b(?:deep|bad)\s+cut\b/,
  /\bblast\b(?!\s+(?:cells?|crisis|phase)\b)|\bexplo(?:de|sion)|\bfire\b|\blightning\b|\bassault|\bstabb|\bgun\s?shot|\bwhiplash|\bbruise|\bcrushed\b|\bearthquake|\blandslide|\b(?:roof|wall|building)\s+collapse/,
  /\b(?:ligament|tendon|muscle|acl|meniscus)\s+(?:tear|rupture)|\b(?:torn|ruptured)\s+(?:\w+\s+)?(?:ligament|tendon|muscle|acl|meniscus)|\bwhile\s+(?:playing|driving|riding|cycling|climbing)\b/,
  /(?<!\bheart\s)\bburn(?:s|t|ed)?\b(?!\s*-?\s*out)|(?<!\b(?:psychological|emotional|mental|childhood)\s)\btrauma\b/,
  /\b(?:dog|snake|animal|monkey|cat|insect)\s*-?\s*bites?\b|\bbitten\b/,
  // Hinglish.
  /\bdu?rgh?atna|\bha+dsa\b|\bhadse\b|\bcho+t(?:h|t)?\b|\bchot(?:en|ein)\b|\bza?khm|\bja?khm|\bgha+yal|\btakkar\b|\bphisal|\bfisal|\bmoch\b|\bkat\s+ga|\bkutt[ae]\b|\bsaa?np\b|\bsaa?mp\b|\bthok\b|\bjhulas/,
  /(?<!\b(?:platelets?|bp|sugar|baal|bal|pressure|counts?|levels?|oxygen|ha?emoglobin|hb|weight|[vw]a[jz]an)\s(?:\w+\s){0,2})\bgir(?:ne|na|kar|ke|\s+(?:gaya|gayi|gaye|gya|gyi|gye|jaye|jaaye|jaun|jau|jata|jati|kar|ke|pada|padi|pade))\b/,
  /\bhadd?i\s+(?:\w+\s+)?(?:t[ou]+t|tod)|\b(?:pair|per|haath|hath|t[a]+ng)\s+(?:t[ou]+t)|\bjal\s+(?:gaya|gayi|gaye|gya|gyi|jaye|jaaye|jane)\b/,
  // Devanagari has no word boundary in a JavaScript regular expression.
  /दुर्घटना|हादस|चोट|एक्सीडेंट|एक्सिडेंट|फ्रैक्चर|घायल/,
]);

// One wrong, missing, extra or swapped letter in one of these words still names it. "injured" is left out because "insured" is one letter away.
const ACCIDENT_SPELLINGS = Object.freeze(['accident', 'accidents', 'accidental', 'injury', 'injuries', 'fracture', 'fractured', 'fractures', 'emergency']);
function oneEditApart(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  const swapped = a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
  return swapped || a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

/** True when a question names an accident, an injury or an emergency, in English or Hinglish, common misspellings included. */
export function namesAccident(question) {
  const text = clean(question);
  return ACCIDENT_WORDS.some(pattern => pattern.test(text))
    || (text.match(/[a-z]{5,}/g) ?? []).some(word => ACCIDENT_SPELLINGS.some(spelling => oneEditApart(word, spelling)));
}

// The subjects each waiting period covers, all from lists the code already holds. Left out on purpose: names that are also a body part or an injury (knee,
// joint, back, vein, skin, ligament, fracture, infection), because "a knee I twisted" would then read as an illness.
const NOT_ILLNESS_CATEGORIES = new Set(['orthopaedic', 'dermatology', 'cosmetic']);
const ILLNESS_FAMILIES = new Set(['cholesterol', 'hernia', 'piles', 'kidney_stone', 'gallbladder', 'prostate', 'uterus']);
const wholeWords = words => new RegExp(String.raw`\b(?:${words.join('|')})\b`);
// The generic words, English and Hinglish.
const GENERIC_ILLNESS = /\billness(?:es)?\b|\bdiseases?\b|\bsick(?:ness(?:es)?)?\b|\bailments?\b|\b(?:falls?|fell|fallen)\s+ill\b|\bb(?:ee|i)maa?r(?:i|iyan|iyon)?\b|\brog\b/;
// Conditions of a specific-disease wait. The one literal list: names that condition-link.js, listed-wait.js and chat-intent.js hold next to body parts, or do not export.
const SPECIFIC_NAMES = Object.freeze([
  GENERIC_ILLNESS,
  wholeWords(TREATMENT_CATEGORY.joint_replacement),
  ...CONDITION_FAMILIES.filter(([id]) => ILLNESS_FAMILIES.has(id) && id !== 'cholesterol').map(([, label]) => label),
  ...Object.values(CONDITION_STRICT_NAMES),
  /\bhysterectom|\btonsil|\badenoid|\bsinus|\bvaricose|arthrit|\bgout\b/,
]);
const ILLNESS_NAMES = Object.freeze([
  ...SPECIFIC_NAMES,
  wholeWords(Object.entries(TREATMENT_CATEGORY).filter(([category]) => !NOT_ILLNESS_CATEGORIES.has(category)).flatMap(([, words]) => words)),
  ...CONDITION_FAMILIES.filter(([id]) => id === 'cholesterol').map(([, label]) => label),
  /\bepilep|\bulcers?\b|\btumou?rs?\b/, // from story-focus.js, chat-intent.js and chat-router.js
]);
const namesOne = (patterns, text) => patterns.some(pattern => pattern.test(text));
const namesIllness = text => namesOne(ILLNESS_NAMES, text) || chronicConditionIdsIn(text).length > 0;
// The pre-existing and maternity words are the topic words of chat-intent.js.
const SUBJECT_OF_WAIT = Object.freeze({
  waiting_initial: text => namesIllness(text) || /\b(?:fever|pneumonia|jaundice|migraine|chikungunya|acidity|bukhar|piliya)\b/.test(text),
  waiting_specific: text => namesOne(SPECIFIC_NAMES, text),
  waiting_ped: text => /pre-?\s?existing|\bped\b/.test(text) || namesIllness(text) || (text.search(PED_TOPIC_WORDS) >= 0 && namesNoSubject(text.replace(PED_TOPIC_WORDS, ' '))),
  waiting_maternity: text => /maternity|delivery|pregnan|c-?\s?section|caesarean|cesarean/.test(text),
});

// "A condition I had before buying the policy" names the pre-existing topic (chat-intent.js) when nothing else is named. These are the words that name nothing:
// the day-one words, frame words, family members and the start of cover.
const FRAME_WORD = new RegExp(String.raw`^(?:treatments?|expenses?|hospitali[sz]ations?|medical|bills?|benefits?|starts?|starting|begins?|everything|anything|shuru|mil(?:ega|egi|enge|ta|ti)|\d+|${FAMILY_RELATION_WORDS})$`);
const DAY_ONE_WORDS = new RegExp(DAY_ONE_QUESTION.source, 'gi');
const isFrameWord = word => FRAME_WORD.test(word) || contentTerms(word).every(term => WEAK.has(term) || WEAK.has(word) || RESIDUAL_FRAME.has(term));
const PED_TOPIC_WORDS = /\bhad\s+(?:it|this|that)\s+before\b|\bbefore\s+(?:buying|i\s+bought|taking)(?:\s+(?:the|this|my)\s+policy)?\b/g;
const namesNoSubject = text => (text.replace(DAY_ONE_WORDS, ' ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).every(isFrameWord);

/**
 * May this waiting period answer the day-one question with a plain "No"? Never for an accident. Otherwise only when the question names a subject this wait
 * covers. An unknown word ("a bee sting") or no subject at all ("Is it covered from day one?") may be about an accident, and a wrong "No" can stop a valid claim.
 */
export function waitMayAnswerNo(factKey, question) {
  if (namesAccident(question)) return false;
  return SUBJECT_OF_WAIT[factKey]?.(clean(question)) === true;
}
