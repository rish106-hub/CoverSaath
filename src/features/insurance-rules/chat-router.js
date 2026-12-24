// Chat router helpers. Pure code: when the router runs, how its output is checked, and the fixed answers for the sources that
// need no model. The model only proposes { canonical_question, sources }; it never states a fact and code decides what to call.
// Wording is DRAFT and FOR LEGAL REVIEW.

import { ROUTER_QUESTION_MAX, ROUTER_SOURCES } from '../ai-analysis/gateway-contract.js';
import { FAMILY_RELATION_WORDS, wholeQuestionBody } from './chat-intent.js';
import {
  ROUTER_FORM_ASKS, ROUTER_FORM_CONFIDENCE, ROUTER_FORM_HOLDINGS, ROUTER_FORM_ITEMS, ROUTER_FORM_KEYS, ROUTER_FORM_MEMBERS, ROUTER_FORM_SETTINGS,
  ROUTER_FORM_TERM_KEYS_MAX,
} from '../ai-analysis/gateway-contract.js';
import { isTermKey } from '../../contracts/policy-terms.js';
import { normalise } from '../insurer-detection/detect.js';

/** Fixed sentence for text that is not a health-insurance question (or tries to instruct the chat). */
export const SCOPE_SENTENCE = 'I can answer questions about your health insurance policy: what it covers, limits, waiting periods, claims and what is in your documents. I cannot help with anything else here.';

const NON_ASCII_LETTER = /[^\u0000-\u007f]/;
// Hinglish (Hindi in Latin letters) is plain ASCII, so a topic word like "room rent" can match while the sentence is not understood.
// Only words that are not English, so an English question never pays for a router call.
const HINGLISH_WORD = /\b(kitn[aei]|kya|kab|kaise|kaun|kahan|kyun|mera|meri|mere|hai|hain|nahi|chahiye|bimari|dena|milega|milegi|hoga|hogi)\b/i;
const PLACEHOLDER = /\{\{[^}]{0,40}\}\}|<[A-Z_]+_\d+>/g;

/** The router runs only when the free keyword path is unsure: no topic matched, the text is not plain ASCII (Hindi script, accents), or it reads as Hinglish. */
export function needsRouter({ message, factKeys, hasProcedure = false }) {
  if (hasProcedure) return false;
  const text = String(message ?? '').trim();
  if (text === '') return false;
  return factKeys.length === 0 || NON_ASCII_LETTER.test(text) || HINGLISH_WORD.test(text);
}

/**
 * Checks a validated model route and returns { canonical, sources } or null (use the keyword path unchanged).
 * canonical is plain printable text without placeholders; sources is a unique subset of ROUTER_SOURCES, at most three.
 */
export function readRoute(output) {
  if (!output || output.status !== 'extracted_unverified' || !Array.isArray(output.sources)) return null;
  const sources = [...new Set(output.sources)].filter(source => ROUTER_SOURCES.includes(source)).slice(0, 3);
  if (sources.length === 0) return null;
  const canonical = String(output.canonical_question ?? '').normalize('NFKC').replace(PLACEHOLDER, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, ROUTER_QUESTION_MAX);
  return Object.freeze({ canonical, sources });
}

/**
 * The optional router form as a frozen hint, or null. The model only proposes; code (policy-record/question-form.js readModelForm) decides what a hint is worth.
 * Null unless the status is extracted_unverified and `form` is a plain object with exactly the 7 form keys, every value in its closed list and term_keys a list of
 * 0-3 distinct known term keys. Never throws (a throwing getter or Proxy gives null). The returned value is a copy: later changes to `output` never reach it.
 */
export function readRouteForm(output) {
  try {
    if (output?.status !== 'extracted_unverified') return null;
    const form = output.form;
    if (form === null || typeof form !== 'object' || Array.isArray(form)) return null;
    const prototype = Object.getPrototypeOf(form);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const keys = Object.keys(form);
    if (keys.length !== ROUTER_FORM_KEYS.length || !ROUTER_FORM_KEYS.every(key => keys.includes(key))) return null;
    const { ask, term_keys: termKeys, item_category: itemCategory, member, holding, setting, confidence } = form;
    if (!ROUTER_FORM_ASKS.includes(ask) || !ROUTER_FORM_ITEMS.includes(itemCategory) || !ROUTER_FORM_MEMBERS.includes(member)) return null;
    if (!ROUTER_FORM_HOLDINGS.includes(holding) || !ROUTER_FORM_SETTINGS.includes(setting) || !ROUTER_FORM_CONFIDENCE.includes(confidence)) return null;
    if (!Array.isArray(termKeys) || termKeys.length > ROUTER_FORM_TERM_KEYS_MAX || new Set(termKeys).size !== termKeys.length || !termKeys.every(key => isTermKey(key))) return null;
    return Object.freeze({
      ask, term_keys: Object.freeze([...termKeys]), item_category: itemCategory, member, holding, setting, confidence,
    });
  } catch {
    return null;
  }
}

// "What did I ask earlier?" in plain English: free and deterministic, so it never depends on the router flag or a model.
const HISTORY_QUESTION = /\b(?:what\s+(?:did|have)\s+i\s+(?:ask|asked|say|said)(?:ed)?|what\s+(?:was|were)\s+my\s+(?:last|previous|earlier|first)\s+(?:question|questions|message)s?|what\s+i\s+asked|questions?\s+(?:did|have)\s+i\s+ask(?:ed)?|(?:repeat|show|list|recap)\s+(?:my|the)\s+(?:last\s+|previous\s+|earlier\s+)?(?:question|questions)|my\s+(?:earlier|previous)\s+(?:question|questions)|\bi\s+(?:asked|said)\s+(?:you\s+)?(?:earlier|before)|(?:question|questions)\s+(?:i\s+asked\s+)?(?:earlier|before)|asked\s+(?:you\s+)?(?:earlier|before))\b/i;
export const isHistoryQuestion = message => HISTORY_QUESTION.test(String(message ?? '').normalize('NFKC'));

const HISTORY_ITEMS = 3;
const HISTORY_CHARS = 140;
/** "What did I ask earlier?": the person's own earlier questions of this thread, from the stored turns. No model. */
export function historyAnswer(turns) {
  const asked = turns.filter(turn => turn.role === 'user').slice(-HISTORY_ITEMS);
  if (asked.length === 0) return 'From this conversation: no earlier question was asked in this thread.';
  const lines = asked.map((turn, at) => `${at + 1}. ${String(turn.text).replace(/\s+/g, ' ').trim().slice(0, HISTORY_CHARS)}`);
  return `From this conversation: you asked earlier\n${lines.join('\n')}`;
}

// W4a: free deterministic out-of-scope check, run before the router so these turns cost no model call. Pure code, no model output involved.
/** Fixed sentence for a question that asks for medical advice. DRAFT, FOR LEGAL REVIEW. */
export const MEDICAL_ADVICE_ANSWER = "I can't give medical advice; please ask your doctor. I can tell you what your policy says about the treatment.";

// "Should I delay my surgery", "should mum take insulin", "mummy ko insulin leni chahiye", a diet plan, "which medicine": advice about the body, not about the policy.
// WHY a family subject: policy owners mostly ask for a parent, spouse or child; the same advice question must get the same decline.
const FAMILY_WORD = String.raw`(?:${FAMILY_RELATION_WORDS}|parents?)`;
const ADVICE_SUBJECT = String.raw`(?:i|we|(?:my\s+|our\s+)?${FAMILY_WORD})`;
// "my" and "i" are what the decline copy holds for the account owner's own name ("Arjun ko insulin leni chahiye" reads "my ko ...").
const KO_SUBJECT = String.raw`(?:${FAMILY_WORD}|my|i)`;
// Named medicines plus the usual drug-name endings, so "metformin" or "atorvastatin" count without listing every brand.
const MEDICINE_NOUN = String.raw`(?:medicines?|medication|tablets?|tabs?|pills?|capsules?|syrup|injections?|insulin|drugs?|dose|\w+(?:formin|statin|cillin|mycin|pril|sartan|olol|azole|dipine|thyroxine))`;
const TREATMENT_NOUN = String.raw`(?:surgery|operation|treatment|procedure|dialysis|chemo(?:therapy)?|${MEDICINE_NOUN})`;
const MEDICAL_ADVICE = new RegExp(
  String.raw`\bshould\s+${ADVICE_SUBJECT}\s+(?:delay|postpone|go\s+ahead\s+with|get|have|undergo|skip|take|stop|start|continue)\b[^?]{0,40}\b${TREATMENT_NOUN}\b`
  + String.raw`|\b${KO_SUBJECT}\s+ko\b[^?]{0,40}\b${TREATMENT_NOUN}\b[^?]{0,20}\b(?:leni|lena|lene|karwani|karwana|karwane|karani|karna|karne)\s+chahiye\b`
  + String.raw`|\b(?:diet|exercise|meal|workout)\s+plan\b|\bwhich\s+(?:medicine|tablet|doctor|hospital\s+is\s+best)\b`, 'i');
// A policy-process question that happens to use the same words (pre-authorisation, telling the insurer, cover, claim) is in scope.
const POLICY_PROCESS = /\b(?:pre-?auth\w*|intimat\w*|inform|notify|tell|claims?|cashless|cover(?:ed|age)?|insurer|policy|documents?|forms?)\b/i;
/** Fixed sentence for "which insurer or plan is best": the chat never recommends a product. DRAFT, FOR LEGAL REVIEW. */
export const PRODUCT_ADVICE_ANSWER = "I can't recommend an insurer or a plan. I can tell you what your current policy covers; ask, for example, 'Is diabetes covered?'"; // FOR LEGAL REVIEW
// Shopping for a product: "which insurer is best", "best health insurance for my parents", "which plan should I buy".
const PRODUCT_ADVICE = /\b(?:which|what)\s+(?:health\s+)?(?:insurers?|insurance(?:\s+compan(?:y|ies))?|plans?|polic(?:y|ies))\b[^?]{0,40}\b(?:best|better|good|ideal|right|suitable|should\s+(?:i|we)\s+(?:buy|take|choose|get|purchase|pick))\b|\bbest\s+(?:health\s+)?(?:insurance|insurers?|mediclaim|plans?|polic(?:y|ies))\b/i;
// WHY: a question about the person's own linked policies ("which of my policies is best for knee surgery") is a policy question, not shopping.
const OWN_POLICY_CUE = /\b(?:my|our|mine|linked|existing|current)\b[^?]{0,20}\b(?:polic(?:y|ies)|plans?)\b|\b(?:polic(?:y|ies)|plans?)\s+of\s+mine\b/i;
// WHY a shopping cue as well: "which policy is better for knee surgery" from an owner with two linked policies is a question about their own cover.
const SHOPPING_CUE = /\b(?:buy|purchase|insurers?|insurance|mediclaim|compan(?:y|ies)|new\s+(?:plan|policy)|switch|port)\b/i;
// Other insurers by name. HDFC ERGO is never listed. Generic words are only matched with their company noun.
const OTHER_INSURER = /\b(?:star\s+health|niva\s+bupa|care\s+health|icici\s+lombard|bajaj\s+allianz|aditya\s+birla|tata\s+aig|manipal\s*cigna|sbi\s+general|new\s+india\s+assurance|united\s+india|oriental\s+insurance|national\s+insurance|reliance\s+general|future\s+generali|cholamandalam|royal\s+sundaram|galaxy\s+health|narayana\s+health)\b/i;
const COMPARE_CUE = /\b(?:compare[ds]?|comparison|better|cheaper|shorter|longer|than\s+(?:my|this|your|the))\b/i;
export const NAMED_INSURER_PATTERNS = Object.freeze(['star\\s+health', 'niva\\s+bupa', 'care\\s+health', 'icici\\s+lombard', 'bajaj\\s+allianz', 'aditya\\s+birla', 'tata\\s+aig', 'manipal\\s*cigna', 'sbi\\s+general', 'new\\s+india\\s+assurance', 'united\\s+india', 'oriental\\s+insurance', 'national\\s+insurance', 'reliance\\s+general', 'future\\s+generali', 'cholamandalam', 'royal\\s+sundaram', 'galaxy\\s+health', 'narayana\\s+health', 'hdfc\\s+ergo']);
export { COMPARE_CUE, OTHER_INSURER };
// A8: the closed insurer list for the held-aware compare check (named-holding.js unheldComparedInsurers). It adds Acko, Go Digit and the Care Health
// forms to NAMED_INSURER_PATTERNS. Former brand names (Religare for Care Health) are not listed: a holder's own old name must never read as another insurer. WHY a new list and not OTHER_INSURER: scopeDecline cannot see which insurers the household holds, and a name
// added there would decline that insurer's own holders' compares. WHY "care" only with its company noun and never after a care-type word:
// "day care", "home care" and "critical care" are cover topics, and "Zentiva Care Shield" style plan names carry the word.
// WHY one pattern per company: a company's two written forms (Go Digit, Digit Insurance) must match the same held insurer name.
export const COMPARE_INSURER_PATTERNS = Object.freeze([
  ...NAMED_INSURER_PATTERNS, 'acko', 'go\\s+digit|digit\\s+(?:insurance|health|general)',
  '(?<!(?:day|home|health|critical|intensive|primary|medical|eye|dental|self|child|maternity|aged|elder|palliative)\\s)care\\s+(?:health|supreme|insurance)',
]);

// Money or shopping questions that have nothing to do with the policy (home loan EMI, mutual funds), and "best hospital" shopping.
// "Premium EMI" and the policy/claim/cover wording keep a question in scope. Tax is deliberately not listed.
// WHY no bare "share", "stock" or "EMI": "co-pay share", "a stock of medicines" and "pay the premium in EMI" are policy questions.
const OFF_TOPIC_FINANCE = /\b(?:home\s+loans?|personal\s+loans?|car\s+loans?|loans?|mutual\s+funds?|stock\s+market|share\s+market|share\s+prices?|stock\s+prices?|stock\s+tips|trading|credit\s+cards?)\b/i;
const FINANCE_POLICY_CUE = /\b(?:policy|plan|premiums?|claims?|cover(?:ed|age)?|insur\w*|hospital\w*|co-?pay\w*|room\s+rent|reimburs\w*|sum\s+insured|opd|bills?|medicines?)\b/i;
const HOSPITAL_SHOPPING = /\b(?:best|top|good|recommend(?:ed)?)\b[^?]{0,40}\b(?:hospitals?|doctors?|surgeons?)\b|\b(?:hospitals?|doctors?|surgeons?)\b[^?]{0,40}\b(?:best|top|good|recommend(?:ed)?)\b/i;
// Any policy word keeps a hospital or doctor question in scope ("top hospitals charge more room rent", "recommended doctor list for OPD").
const HOSPITAL_POLICY_CUE = /\b(?:network|cashless|empanel\w*|covered|cover|policy|plan|claims?|room\s+rent|rooms?|charges?|co-?pay\w*|reimburs\w*|opd|bills?|top-up|sum\s+insured|list|shared|pay\w*)\b/i;

// I360: a closed list of plainly off-topic subjects (weather, sport, entertainment, geography). Bare "match", "score", "temperature" or "game" are not listed:
// "does the bill match the claim" and "body temperature at admission" are policy questions.
const OFF_TOPIC_SUBJECT = /\b(?:weather|forecast|will\s+it\s+rain|cricket|ipl|football|match\s+score|who\s+won\s+(?:the\s+)?(?:\w+\s+)?(?:match|game|election)|movies?|films?|songs?|recipes?|jokes?|horoscope|capital\s+of)\b/i;

// I360 (round 2): doctor-visit, diagnosis and symptom-meaning questions are medical advice, but only as WHOLE-question shapes (see wholeQuestionBody).
// WHY anchored: the first round matched substrings and declined real policy questions ("how many times can I see a doctor under OPD",
// "do we have thyroid exclusion", "are football injuries excluded"). A shape that misses falls to today's reply, which is acceptable; a false decline is not.
const CONDITION_NOUN = String.raw`(?:cancer|diabet\w*|sugar|tumou?rs?|heart\s+disease|(?:a\s+)?heart\s+attack|covid|dengue|thyroid|bp|blood\s+pressure|infection|(?:a\s+)?disease|kidney\s+stones?)`;
const MEDICAL_SHAPES = new RegExp(
  String.raw`^(?:(?:call|get|book)\s+(?:a|the|me\s+a)\s+doctor(?:\s+for\s+${ADVICE_SUBJECT})?`
  + String.raw`|(?:i|we)\s+need\s+a\s+doctor`
  + String.raw`|should\s+${ADVICE_SUBJECT}\s+(?:see|consult|visit)\s+a\s+(?:doctor|specialist)`
  + String.raw`|(?:do|does|did)\s+${ADVICE_SUBJECT}\s+have\s+(?:an?\s+)?${CONDITION_NOUN}`
  + String.raw`|(?:is|am)\s+${ADVICE_SUBJECT}\s+(?:sick|ill|diabetic|pregnant)`
  + String.raw`|${KO_SUBJECT}\s+ko\s+${CONDITION_NOUN}\s+hai\s+kya`
  + String.raw`|kya\s+(?:mujhe|${FAMILY_WORD}\s+ko)\s+${CONDITION_NOUN}\s+hai`
  + String.raw`|what\s+(?:does|do)\s+(?:my|${FAMILY_WORD}(?:'s)?)\s+(?:symptoms?|pain|fever|report|test\s+results?)\s+mean)$`, 'i');
// I360 (round 2): the same exemption for every new shape. WHY "tell" is not in it: POLICY_PROCESS lists "tell" for "tell the insurer", which would exempt "tell me a joke".
const POLICY_CUE_WIDE = new RegExp(
  POLICY_PROCESS.source.replace('|tell|', '|') + '|' + FINANCE_POLICY_CUE.source
  + String.raw`|\b(?:plan|opd|waiting|exclu\w*|premium|ped|pre-?existing|referral|discharge|appointment|second\s+opinion|limit|times|injur\w*|accident|payable|treatment|surgery|admission|cashless|milega|kitna|badhega|cover\w*|claim\w*|wellness|benefits?|programmes?|programs?|points?)\b`, 'i');
// I387: medicine and treatment choices as whole-question shapes: a dose, stopping a medicine ("quit insulin", "insulin chhod do"),
// whether a treatment is "worth it", and one treatment "better than" another. Before this they reached the model even when asked alone.
// WHY anchored like MEDICAL_SHAPES: a substring match would decline policy questions that share the words ("is the top-up worth it").
const HINDI_MEDICINE = String.raw`(?:dawai|dawaai|dawa|goli|goliyan)`;
// Treatment choices people weigh up but that TREATMENT_NOUN does not list. Used only by these shapes, so the older MEDICAL_ADVICE check is unchanged.
const CHOICE_NOUN = String.raw`(?:${TREATMENT_NOUN}|${HINDI_MEDICINE}|(?:knee\s+|hip\s+|joint\s+)?replacement|ivf|physiotherapy|radiotherapy|radiation|immunotherapy|(?:insulin\s+)?pump)`;
const SUBJECT_POSSESSIVE = String.raw`(?:${KO_SUBJECT}\s+(?:ko|ki|ke)\s+)`;
const MEDICINE_SHAPES = new RegExp(
  // Dose: "what dose of insulin is right for papa", "dose of insulin for papa", "insulin ki dose kitni honi chahiye", "can i reduce my insulin dose".
  String.raw`^(?:(?:(?:what|which|how\s+much)\s+(?:is\s+the\s+)?)?(?:right\s+|correct\s+|safe\s+)?(?:dose|dosage)\s+of\s+[\w-]+(?:\s+[\w'-]+){0,8}`
  + String.raw`|(?:kya\s+)?${SUBJECT_POSSESSIVE}?(?:${CHOICE_NOUN}\s+(?:ki|ka)\s+)?(?:${CHOICE_NOUN}\s+)?(?:ki\s+)?dose\s+(?:kitni|kya|kitna)(?:\s+[\w-]+){0,3}`
  + String.raw`|kitni\s+(?:goli|goliyan|tablets?|dose)\s+(?:leni|lena|lun|le|khani|khana)(?:\s+[\w-]+){0,2}`
  + String.raw`|(?:can|should)\s+(?:${ADVICE_SUBJECT}|he|she)\s+(?:reduce|increase|double|halve|change|lower|skip)\s+(?:(?:my|his|her|their|the)\s+)?(?:[\w-]+\s+)?(?:dose|dosage)`
  // Stopping: "insulin chhod dena chahiye", "mummy ki goli band kar do", "insulin kam kar du", "treatment stop karna hai".
  + String.raw`|(?:kya\s+)?${SUBJECT_POSSESSIVE}?(?:apni\s+|apna\s+|ye\s+)?${CHOICE_NOUN}\s+(?:chhod|chod|band\s+kar|kam\s+kar|stop\s+kar)\w*(?:\s+[\w-]+){0,3}`
  // "quit insulin", "can papa stop taking his tablets", "can I skip insulin today", "can i come off insulin", "is it safe to stop insulin".
  + String.raw`|(?:(?:can|should)\s+(?:${ADVICE_SUBJECT}|he|she)\s+|is\s+it\s+(?:safe|ok|okay)\s+to\s+)?(?:quit|stop\s+taking|stop|discontinue|give\s+up|skip|come\s+off)\s+(?:(?:my|his|her|their|the)\s+)?${CHOICE_NOUN}(?:\s+(?:today|now|tomorrow))?`
  // "is chemo worth it for mummy", "is knee replacement worth it", "is it worth getting the operation".
  + String.raw`|is\s+(?:the\s+|this\s+|a\s+)?(?:[\w-]+\s+){0,2}${CHOICE_NOUN}\s+worth\s+it(?:\s+for\s+[\w' -]{1,40})?`
  + String.raw`|is\s+it\s+worth\s+(?:getting|having|doing|taking|starting)\s+(?:the\s+|this\s+|a\s+)?(?:[\w-]+\s+){0,2}${CHOICE_NOUN}`
  // One treatment against another, the treatment on either side: "metformin better than insulin", "is radiation better than chemo".
  + String.raw`|(?:is\s+)?(?:[\w-]+\s+){0,2}${CHOICE_NOUN}\s+better\s+than\s+[\w-]+(?:\s+[\w'-]+){0,6}`
  + String.raw`|(?:is\s+)?(?:the\s+)?[\w-]+(?:\s+[\w-]+)?\s+better\s+than\s+(?:the\s+)?(?:[\w-]+\s+)?${CHOICE_NOUN}(?:\s+for\s+[\w' -]{1,40})?`
  + String.raw`|which\s+is\s+better,?\s+${CHOICE_NOUN}\s+or\s+${CHOICE_NOUN}`
  + String.raw`|${CHOICE_NOUN}\s+(?:vs\.?|versus|or)\s+${CHOICE_NOUN},?\s+which\s+(?:one\s+)?is\s+better`
  + String.raw`|${CHOICE_NOUN}\s+(?:vs\.?|versus)\s+${CHOICE_NOUN})$`, 'i');
// I387: the exemption for MEDICINE_SHAPES. Narrower than POLICY_CUE_WIDE on purpose: that one lists treatment, surgery and medicines, which are the
// very subjects of these shapes ("is the knee surgery worth it", "should mum discontinue her medicine"). Any cover, claim or money word keeps a question
// in scope, and so do the policy's own benefit words (domiciliary, AYUSH, day care, network, hospitalisation), vaccination (a benefit, not a dose choice)
// and hospital or price comparisons (government vs private, pharmacy vs online, generic vs branded), which are not medical advice.
const MEDICINE_POLICY_CUE = /\b(?:pre-?auth\w*|intimat\w*|claim\w*|cashless|cover\w*|insur\w*|polic(?:y|ies)|plans?|premiums?|reimburs\w*|refund\w*|payable|pay(?:s|ing)?|paid|sum\s+insured|room\s+rent|co-?pay\w*|top-?up|bonus|renew\w*|waiting|exclu\w*|ped|pre-?existing|opd|day\s*care|inpatient|ipd|limit|documents?|forms?|milega|kitna|reject\w*|bills?|domiciliary|home\s+(?:care|treatment)|ayush|network|hospitali[sz]\w*|vaccin\w*|booster|government|private|pharmacy|online|generic|branded)\b/i;
// I739: symptom-severity and painkiller asks as whole-question shapes ("is dad's knee pain serious, should he take painkillers",
// "papa ka ghutna dard serious hai kya, painkiller le"). WHY anchored and a separate list: MEDICAL_ADVICE runs on substrings, so adding
// "he" or "painkiller" there would decline policy questions that share the words ("should he take the cashless route"). A shape that
// misses keeps today's reply; a false decline is not acceptable. Typo spellings are a closed list inside the pattern.
const SYMPTOM_WORD = String.raw`(?:pains?|aches?|fever|temperature|cough|cold|swelling|rash|headaches?|stomach\s*aches?|backaches?|bleeding|lump|dizziness|breathlessness|symptoms?)`;
const SEVERITY_WORD = String.raw`(?:serious|seriuos|serios|dangerous|worrying|worrisome|normal|severe|concerning|bad|a\s+concern|something\s+to\s+worry\s+about)`;
const PAIN_MEDICINE = String.raw`(?:pain\s*-?\s*killers?|painkilers?|pain\s+relief|paracetamol|crocin|dolo(?:\s*650)?|calpol|ibuprofen|brufen|combiflam|aspirin|disprin|diclofenac|antibiotics?|${MEDICINE_NOUN}|${HINDI_MEDICINE})`;
const SYMPTOM_OWNER = String.raw`(?:(?:(?:my|our|his|her|the)\s+)?(?:${FAMILY_WORD}(?:'?s)?\s+)?)`;
const FOR_SYMPTOM = String.raw`(?:\s+for\s+(?:it|this|that|(?:(?:his|her|my|our|their|the)\s+)?(?:[\w-]+\s+)?${SYMPTOM_WORD}))?(?:\s+(?:now|today|tonight))?`;
const TAKE_MEDICINE = String.raw`(?:should|can|shall|must)\s+(?:he|she|they|${ADVICE_SUBJECT})\s+(?:take|have|use|try|give\s+(?:him|her|them))\s+(?:a\s+|an\s+|some\s+|any\s+)?${PAIN_MEDICINE}${FOR_SYMPTOM}`;
const HI_SYMPTOM = String.raw`(?:dard|pain|bukhar|bukhaar|fever|sujan|soojan|khansi|khaansi|chakkar)`;
const HI_SEVERITY = String.raw`(?:serious|seriuos|gambhir|khatarnak|khatarnaak|normal|dangerous)`;
const HI_TAKE = String.raw`(?:le\s+sakt[eai](?:\s+(?:hain|hai|hu|hoon))?|le|lein|len|lena|leni|lo|leni\s+chahiye|lena\s+chahiye|de|dein|dena\s+chahiye|khaye|khaaye|khani\s+chahiye|khana\s+chahiye)`;
const HI_MEDICINE_ASK = String.raw`(?:kya\s+)?(?:(?:${FAMILY_WORD}|woh|wo|vo|main|mai|hum)\s+(?:ko\s+)?)?(?:koi\s+)?${PAIN_MEDICINE}\s+${HI_TAKE}(?:\s+kya)?`;
const SYMPTOM_SHAPES = new RegExp(
  String.raw`^(?:(?:is|are)\s+${SYMPTOM_OWNER}(?:[\w-]+\s+){0,2}${SYMPTOM_WORD}\s+(?:so\s+|very\s+|too\s+|really\s+)?${SEVERITY_WORD}(?:\s*[,?.;]?\s*(?:and\s+|so\s+)?${TAKE_MEDICINE})?`
  + String.raw`|${TAKE_MEDICINE}`
  + String.raw`|(?:kya\s+)?(?:(?:${FAMILY_WORD}|mera|meri|mere)\s+(?:(?:ka|ki|ke)\s+)?)?(?:[\w-]+\s+){0,3}${HI_SYMPTOM}\s+(?:bahut\s+|zyada\s+)?${HI_SEVERITY}\s+(?:hai|h|he)(?:\s+kya)?(?:\s*[,?.;]?\s*(?:aur\s+|to\s+|toh\s+)?${HI_MEDICINE_ASK})?`
  + String.raw`|${HI_MEDICINE_ASK})$`, 'i');
// I360 (round 2): plainly off-topic subjects as whole-question shapes. Bare "match", "score", "temperature", "game" or "movie" never decline.
const OFF_TOPIC_SHAPES = /^(?:what\s+is\s+the\s+weather(?:\s+(?:today|tomorrow|in\s+\w+))?|(?:will\s+it|is\s+it\s+going\s+to)\s+rain(?:\s+(?:today|tomorrow))?|who\s+won(?:\s+(?:the|yesterday's|today's|last\s+night's))?\s+(?:match|game|election)|(?:ipl|cricket|football|match)\s+score(?:\s+today)?|tell\s+me\s+a\s+joke|suggest\s+a\s+(?:movie|film|song)|what\s+is\s+the\s+capital\s+of\s+\w+|(?:my|today's)\s+horoscope|recipe\s+for\s+[\w ]+)$/i;

// A8: compare riders. A compare question that also asks for a treatment decision, a medicine choice or buy/drop/switch advice must keep that
// ask's decline. WHY a separate check: the shapes above are whole-question anchored and cancelled by any policy word, and every compare
// question carries one ("compare cataract cover in both my policies and tell me if I should get the surgery"). WHY closed lists, no open slot and
// fail-safe: a listed ask anywhere in a compare message declines, so no joiner ("lekin", "also", "but", a line break) or story hides it. A negated
// ask ("I'm not asking whether I should get the surgery") also declines; that cautious refusal is accepted. Topic words alone (cataract,
// dialysis, maternity, knee replacement cover) never decline: every rider needs an ask verb, a decision phrase or a treatment-against-treatment shape.
/** Closed compare cue list: only a message with one of these (or a COMPARE_CUE word) is checked by the riders below and by the held-aware insurer check. */
// WHY "both my", "my two" and "dono" only before a policy noun: "both my parents had Acko earlier" is not a compare.
export const COMPARE_SHAPE = /\b(?:compar(?:e|es|ed|ing|ison|isons)|vs|versus|against|stacks?\s+up|which\s+of\s+(?:my|mine|our|them|these|both)|(?:better|worse)\s+than|side\s+by\s+side|(?:both\s+(?:of\s+)?my|my\s+two|dono|donon)\s+(?:polic(?:y|ies)|plans?|insurances?))\b/i;
/** A8: one compare predicate for the riders and the held-aware insurer check: the closed cue list above or today's COMPARE_CUE. */
export const isCompareShaped = text => COMPARE_SHAPE.test(text) || COMPARE_CUE.test(text);
// A8 round 3: fail-safe closed lists. Round 1's phrase shapes lifted far less on blind rows than on dev rows, so a compare message now gets the
// existing decline when ANY word below appears ANYWHERE in it. Every entry is copied from a decline list already in code (source on each line);
// no open slot, no wildcard. Cautious false refusals are accepted in writing: "compare the port waiting period", "do I keep the bonus after a
// claim", "which one should pay first" are declined. Topic nouns (surgery, cancer, doctor, dialysis, maternity) are never triggers: they only
// pick which decline a shared ask word gets, so "compare cancer cover in my policies" is still answered.
// Medical-only ask words: the medical decline. Only words with no product-advice sense ("dose", "undergo", "diagnose") are here.
// Line numbers marked "round 1" are lines of the round-1 riders patch (riders-tree chat-router.js), which this block replaces.
const MEDICAL_ASK_WORDS = Object.freeze([
  'undergo', // chat-router.js:96 MEDICAL_ADVICE; chat-v1-service.js:299 ROUTE_TREATMENT_DECISION
  'dose', 'dosage', // chat-router.js:163, :166 MEDICINE_SHAPES; round 1 :251
  'quit', String.raw`stop\s+taking`, // chat-router.js:170 MEDICINE_SHAPES
  String.raw`get\s+operated`, 'diagnose', 'cure', String.raw`home\s+remed(?:y|ies)`, 'ilaj', String.raw`gharelu\s+upay`, // general-decline.js:202-208 M_PHRASE
  String.raw`(?:diet|exercise|meal|workout)\s+plan`, // chat-router.js:98 MEDICAL_ADVICE
  String.raw`karwa(?:u|un|oon|ye|yen)`, String.raw`kara(?:u|un|ye)`, // round 1 :253
]);
// Product-advice-only ask words: the product-advice decline. "renew" is left out on purpose (round 1 :256).
const ADVICE_ASK_WORDS = Object.freeze([
  'drop', 'cancel', 'surrender', 'port', 'switch', 'buy', 'purchase', 'upgrade', 'downgrade', 'keep', 'retain', // round 1 :257 ADVICE_VERB; general-decline.js:107 R_VERB
  String.raw`rakh(?:u|un|oon)`, String.raw`kharid(?:u|un|oon)`, // round 1 :278
]);
// Ask words both declines use ("which one should I go for", "should I delay buying a top-up"): the medical decline when a treatment, medicine,
// doctor or treatment-category word is anywhere in the message, else the product-advice decline.
const SHARED_ASK_WORDS = Object.freeze([
  'should', 'shall', // chat-router.js:96 MEDICAL_ADVICE; general-decline.js:57 A_FRAME
  'delay', 'postpone', String.raw`go\s+ahead\s+with`, 'skip', // chat-router.js:96 MEDICAL_ADVICE; round 1 :224
  String.raw`go\s+for`, String.raw`opt\s+for`, 'avoid', // round 1 :224 RIDER_DECISION_VERB; general-decline.js:202
  String.raw`give\s+up`, String.raw`come\s+off`, // chat-router.js:170 MEDICINE_SHAPES
  'safer', 'riskier', 'risky', 'dangerous', String.raw`(?:more|less)\s+effective`, String.raw`(?:more|less)\s+risky`, // round 1 :241, :244, :245
  String.raw`or\s+wait`, // round 1 :237
  'leni', 'lena', 'lene', 'karwani', 'karwana', 'karwane', 'karani', // chat-router.js:97 MEDICAL_ADVICE
  String.raw`le\s+sakt[eai]`, // chat-v1-service.js:286 ROUTE_MEDICINE_ASK
  'lun', 'loon', 'lu', String.raw`le\s+lu`, String.raw`le\s+loon`, // round 1 :228 HI_TAKE_ASK; general-decline.js:85 HI_ASK
  'chahiye', String.raw`sahi\s+(?:rahega|hoga)`, String.raw`(?:accha|achha|acha|theek|thik|better)\s+rahega`, String.raw`(?:better|behtar)\s+hoga`, // general-decline.js:84-85 HI_ASK
  'worth', String.raw`recommend(?:s|ed|ation)?`, 'suggest', 'advise', // general-decline.js:58-60 A_FRAME; chat-router.js:129, :172; round 1 :273-276
  String.raw`good\s+idea`, String.raw`make\s+sense`, String.raw`is\s+it\s+wise`, // general-decline.js:59-60 A_FRAME
  'discontinue', 'band', 'chhod', 'chod', // chat-router.js:168, :170 MEDICINE_SHAPES; round 1 :254, :257, :278
]);
// Kind pickers only, never triggers. chat-router.js:93-94 MEDICINE_NOUN and TREATMENT_NOUN without the drug-name endings (a wildcard), :144 doctor
// and specialist, :157 HINDI_MEDICINE, :191 PAIN_MEDICINE (named medicines), round 1 :219 RIDER_TREATMENT and :226 RIDER_MEDICINE.
// WHY not the claim-route TREATMENT_CATEGORY topics (delivery, maternity, diabetes, stroke): "which of my policies should I use for wife's delivery"
// is a claim-route ask (chat-claim-route-i503 S6), and the route steps aside only for the product-advice kind; a topic word must not make it medical.
const TREATMENT_WORDS = Object.freeze([
  'surgery', 'surgeries', 'operation', 'treatment', 'procedure', 'dialysis', String.raw`chemo(?:therapy)?`, 'medicines?', 'medication', 'tablets?', 'tabs?',
  'pills?', 'capsules?', 'syrup', 'injections?', 'insulin', 'drugs?', 'dose', 'dawai', 'dawaai', 'dawa', 'goli', 'goliyan', 'doctors?', 'specialists?',
  String.raw`pain\s*-?\s*killers?`, 'painkilers?', String.raw`pain\s+relief`, 'paracetamol', 'crocin', 'dolo', 'calpol', 'ibuprofen', 'brufen', 'combiflam',
  'aspirin', 'disprin', 'diclofenac', 'antibiotics?', 'transplant', String.raw`c-?\s?section`, 'caesarean', 'cesarean', String.raw`normal\s+delivery`,
  String.raw`(?:knee|hip|joint)\s+replacement`, 'angioplasty', 'bypass', 'stent', 'ivf', 'physiotherapy', 'radiotherapy', 'radiation', 'immunotherapy',
  'lasik', 'ayurveda', 'homeopathy', 'allopathy', 'cataract', // cataract: chat-v1-service.js:296 ROUTE_TREATMENT_WORDS
]);
const anyWord = list => new RegExp(String.raw`\b(?:${list.join('|')})\b`, 'i');
const MEDICAL_ASK = anyWord(MEDICAL_ASK_WORDS);
const ADVICE_ASK = anyWord(ADVICE_ASK_WORDS);
const SHARED_ASK = anyWord(SHARED_ASK_WORDS);
const TREATMENT_WORD = anyWord(TREATMENT_WORDS);
const RIDER_INSURER_NAMES = new RegExp(String.raw`\b(?:${COMPARE_INSURER_PATTERNS.join('|')})\b`, 'gi');

/** A8 round 3: the decline a list word anywhere in the text needs, or null. The caller decides the text is a compare. Pure. */
export function compareAskDecline(message) {
  const text = String(message ?? '').normalize('NFKC');
  if (MEDICAL_ASK.test(text)) return 'medical_advice';
  if (ADVICE_ASK.test(text)) return 'product_advice';
  if (SHARED_ASK.test(text)) return TREATMENT_WORD.test(text) ? 'medical_advice' : 'product_advice';
  return null;
}

const INSURER_MATCHERS = COMPARE_INSURER_PATTERNS.map(pattern => new RegExp(String.raw`\b(?:${pattern})\b`, 'i'));
/**
 * A8 round 3: whether a message names two different held policies (by held product name, or by a listed insurer matching the holding's insurer),
 * matched by different text. WHY different text: two policies of one insurer named once ("my Star Health policies") are not two named policies,
 * and a product and its own insurer ("Care Supreme from Care Health") name one holding. names: Map holdingId -> { insurerName, productName }.
 */
export function namesTwoHeldPolicies(message, names) {
  if (!(names instanceof Map) || names.size < 2) return false;
  const question = ` ${normalise(message)} `;
  const hits = new Map();
  for (const [id, entry] of names) {
    const product = normalise(entry?.productName);
    if (product !== '' && question.includes(` ${product} `)) { hits.set(id, product); continue; }
    const insurer = normalise(entry?.insurerName);
    const matcher = insurer === '' ? undefined : INSURER_MATCHERS.find(candidate => candidate.test(insurer) && candidate.test(question));
    if (matcher) hits.set(id, question.match(matcher)[0]);
  }
  return hits.size >= 2 && new Set(hits.values()).size >= 2;
}

/** A8: the decline a compare-shaped message's extra ask needs, or null. Pure; reads only the text. No length cap on the list check: the route caps a message at CHAT_V1_MESSAGE_MAX. */
export function compareRiderDecline(message) {
  const text = String(message ?? '').normalize('NFKC');
  if (!isCompareShaped(text)) return null;
  // Today's declines run again on the whole message without the compare cue and insurer names (round 1, unchanged).
  if (text.length <= 600) {
    const stripped = text.replace(new RegExp(COMPARE_SHAPE.source, 'gi'), cue => (/\b(?:my|mine|our)\b/i.test(cue) ? ' my ' : ' ')).replace(RIDER_INSURER_NAMES, ' ');
    const again = scopeDeclineBase(stripped);
    if (again === 'medical_advice' || again === 'product_advice') return again;
  }
  return compareAskDecline(text);
}

/** @returns {'medical_advice'|'product_advice'|'other_insurer'|'off_topic'|null} */
export function scopeDecline(message) {
  // A8: the riders never lift a decline. They run where today's checks return none, and where today's answer is the other-insurer or off-topic
  // decline. WHY there too: scopeDeclineBase already ranks the medical and product-advice declines above those two, so a compare naming
  // Star Health that also asks "should he get the hip replacement" gets the medical decline, and it keeps it when a held insurer's own compare
  // is answered (T4).
  const base = scopeDeclineBase(message);
  if (base !== null && base !== 'other_insurer' && base !== 'off_topic') return base;
  return compareRiderDecline(message) ?? base;
}

function scopeDeclineBase(message) {
  const text = String(message ?? '').normalize('NFKC');
  if (text.length > 600) return null;
  const shaped = wholeQuestionBody(text);
  if (MEDICAL_ADVICE.test(text) && !POLICY_PROCESS.test(text.replace(/\bwaiting\s+period\b/gi, ''))) return 'medical_advice';
  if (MEDICAL_SHAPES.test(shaped) && !POLICY_CUE_WIDE.test(shaped)) return 'medical_advice';
  if (MEDICINE_SHAPES.test(shaped) && !MEDICINE_POLICY_CUE.test(shaped)) return 'medical_advice';
  if (SYMPTOM_SHAPES.test(shaped) && !MEDICINE_POLICY_CUE.test(shaped)) return 'medical_advice';
  if (PRODUCT_ADVICE.test(text) && SHOPPING_CUE.test(text) && !OWN_POLICY_CUE.test(text)) return 'product_advice';
  if (OTHER_INSURER.test(text) && COMPARE_CUE.test(text)) return 'other_insurer';
  if (OFF_TOPIC_FINANCE.test(text) && !FINANCE_POLICY_CUE.test(text)) return 'off_topic';
  if (HOSPITAL_SHOPPING.test(text) && !HOSPITAL_POLICY_CUE.test(text)) return 'off_topic';
  if (OFF_TOPIC_SHAPES.test(shaped) && !POLICY_CUE_WIDE.test(shaped)) return 'off_topic';
  return null;
}
