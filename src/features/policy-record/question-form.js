// Question form (TPR W6a): turns one chat message into a closed-enum form that a single verdict engine can read, using code only.
// Why it exists: S3 fills the form by code with no new model call. A form is complete only when every word of the message is accounted
// for by a closed list; anything code cannot fully account for is an incomplete form (ask "other", reason set), never a guess.
// Pure module: no I/O, no logging, no model call, no clock, no randomness. Every exported function never throws.
// Nothing in src calls these functions yet (the router form fields land in a later slice).
// Wording lists are copies of W6-design.md L9 plus W6b-design.md section 4, as trimmed by the W6b adversarial pass; tests/question-form.test.mjs drift-checks them against the product's own lists.

import { TOPIC_RULES } from '../insurance-rules/chat-intent.js';
import { messageNegated } from '../insurance-rules/condition-link.js';
import { QUESTION_BANK, bankTokens, matchQuestion } from '../question-bank/index.js';
import { FACT_KEY_TO_TERM_FAMILY, TERM_FAMILIES, SUBLIMIT_WORD_TO_CATEGORY } from '../../contracts/policy-terms.js';

export const QUESTION_FORM_VERSION = 'question-form/v1';

// One source for the router form lists and this form (the router schema itself is unchanged in W6a).
export {
  ROUTER_FORM_ASKS as FORM_ASKS, ROUTER_FORM_ITEMS as FORM_ITEMS, ROUTER_FORM_MEMBERS as FORM_MEMBERS,
  ROUTER_FORM_SETTINGS as FORM_SETTINGS, ROUTER_FORM_CONFIDENCE as FORM_CONFIDENCE,
} from '../ai-analysis/gateway-contract.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

// Form value set for the holding: an index is never produced by code in S3.
export const FORM_HOLDINGS = deepFreeze(['all', 'unspecified']);

export const FORM_REASONS = deepFreeze([
  'empty', 'too_long', 'non_ascii', 'placeholder', 'other_person', 'unaccounted_word', 'topic_mismatch', 'no_topic', 'no_ask', 'ask_incompatible',
  'two_asks', 'mixed_holding_term', 'scope_unresolved', 'too_many_terms', 'item_multi', 'member_multi', 'holding_named', 'setting_multi',
  'bank_disagrees', 'bank_fold_word', 'bank_inexact', 'bank_canonical_incomplete', 'bank_ask_mismatch', 'bank_no_cue', 'no_model_form', 'model_low',
  'model_other', 'model_no_code_topic', 'model_family_mismatch', 'model_drops_topic', 'model_ask_incompatible', 'model_scope_mismatch',
  'model_item_unverified', 'model_cue_mismatch', 'error',
]);

// The question bank folds these words into another meaning (match.js), so a bank hit that rests on one is never trusted.
export const BANK_FOLD_WORDS = /\b(?:paid|payable|included|includes|include|reimbursed|allowed|milega|milegi|hoga|hogi|charges?|costs?|expenses?|bills?|price)\b/i;

// TOPIC_RULES index -> rule name (index order of chat-intent.js TOPIC_RULES; a drift test pins the length and the ids).
export const RULE_NAMES = deepFreeze([
  'room_rent', 'icu', 'copay', 'sub_limit', 'preexisting', 'maternity', 'specific', 'initial', 'waiting',
  'sum_insured', 'deductible', 'restoration', 'day_care', 'pre_post', 'ambulance', 'period', 'grace', 'free_look',
  'ncb', 'cashless', 'pre_auth', 'intimation', 'submit', 'premium', 'ayush', 'mental', 'portability', 'exclusion',
]);

// Per topic rule: the closed phrases a person can type for it. Each phrase must itself match its topic rule (drift test).
export const TOPIC_PHRASES = deepFreeze({
  room_rent: [
    'room rent', 'room-rent', 'roomrent', 'room cap', 'room category', 'room categories', 'private room', 'single room',
    'single private room',
  ],
  icu: [
    'icu', 'intensive care', 'intensive care unit',
  ],
  copay: [
    'co-pay', 'copay', 'co pay', 'co-payment', 'copayment', 'co payment', 'co-pays', 'copays',
  ],
  sub_limit: [
    'sub-limit', 'sublimit', 'sub limit', 'sub-limits', 'sublimits', 'sub limits',
  ],
  preexisting: [
    'pre-existing', 'preexisting', 'pre existing', 'ped',
  ],
  maternity: [
    'maternity', 'delivery', 'pregnancy', 'pregnant', 'c-section', 'c section', 'caesarean', 'cesarean',
  ],
  specific: [
    'cataract', 'hernia', 'knee', 'knee replacement', 'joint replacement', 'hip replacement', 'hysterectomy', 'piles',
    'tonsil', 'tonsils',
  ],
  initial: [
    'initial waiting period', 'initial waiting', 'initial period', 'first 30 days', 'first month', '30 days', '30-day',
    '30 day',
  ],
  waiting: [
    'waiting period', 'waiting periods', 'waiting', 'waiting time',
  ],
  sum_insured: [
    'sum insured', 'cover amount', 'coverage amount', 'total cover', 'total coverage', 'cover limit', 'cover size',
    'how much cover', 'how much coverage',
  ],
  deductible: [
    'deductible', 'deductibles',
  ],
  restoration: [
    'restoration', 'restore', 'restored', 'recharge', 'recharged', 'reload', 'reinstatement', 'reinstated', 'refill',
    'exhausted',
  ],
  day_care: [
    'day care', 'daycare', 'day-care',
  ],
  pre_post: [
    'pre hospitalisation', 'pre-hospitalisation', 'pre hospitalization', 'pre-hospitalization', 'post hospitalisation',
    'post-hospitalisation', 'post hospitalization', 'post-hospitalization', 'pre and post hospitalisation',
    'pre and post hospitalization', 'before admission', 'after discharge',
  ],
  ambulance: [
    'ambulance', 'road ambulance',
  ],
  period: [
    'renew', 'renewal', 'renewal date', 'expiry', 'expiry date', 'expire', 'expires', 'policy period', 'policy term',
    'end date', 'valid', 'validity', 'start date', 'commencement', 'kab tak', 'till when', 'until when', 'covered till',
    'covered until', 'valid until', 'valid till',
  ],
  grace: [
    'grace', 'grace period',
  ],
  free_look: [
    'free look', 'free-look', 'freelook', 'free look period', 'cooling off', 'cooling-off',
  ],
  ncb: [
    'no claim bonus', 'no-claim bonus', 'no claim', 'ncb', 'bonus', 'cumulative bonus',
  ],
  cashless: [
    'cashless', 'network hospital', 'network hospitals',
  ],
  pre_auth: [
    'pre-auth', 'preauth', 'pre auth', 'pre-authorisation', 'pre-authorization', 'preauthorisation', 'preauthorization',
    'pre authorisation', 'pre authorization',
  ],
  intimation: [
    'intimation', 'intimate', 'inform the insurer',
  ],
  submit: [
    'submit', 'submitted', 'submission', 'file a claim', 'claim deadline', 'reimburse', 'reimbursement', 'reimbursed',
  ],
  premium: [
    'premium', 'premiums', 'how much do i pay',
  ],
  ayush: [
    'ayush',
  ],
  mental: [
    'mental', 'mental health', 'mental illness',
  ],
  portability: [
    'portability', 'portable',
  ],
  exclusion: [
    'exclusion', 'exclusions', 'excluded', 'exclude', 'not covered', 'not cover',
  ],
});

// Per topic rule: the default ask with no cue (null = a cue is required), the cue ask -> form ask map (a cue outside the map is incompatible),
// and an optional fixed low reason. maternity is the only rule with two families: the ask picks the family.
export const RULE_ASKS = deepFreeze({
  room_rent: { def: 'how_much', cues: { how_much: 'how_much', is_covered: 'is_covered' } },
  icu: { def: 'how_much', cues: { how_much: 'how_much', is_covered: 'is_covered' } },
  copay: { def: 'cost_share', cues: { how_much: 'cost_share', is_covered: 'cost_share' } },
  sub_limit: { def: 'how_much', cues: { how_much: 'how_much', is_covered: 'how_much' } },
  preexisting: { def: 'waiting', cues: { waiting: 'waiting', how_much: 'waiting' } },
  maternity: { def: null, cues: { waiting: 'waiting', is_covered: 'is_covered', how_much: 'how_much' }, familyByAsk: { waiting: ['wait.maternity'], is_covered: ['cover.maternity'], how_much: ['cover.maternity'] } },
  specific: { def: null, cues: { waiting: 'waiting' } },
  initial: { def: 'waiting', cues: { waiting: 'waiting', how_much: 'waiting' } },
  waiting: { def: 'waiting', cues: { waiting: 'waiting', how_much: 'waiting' } },
  sum_insured: { def: 'schedule_fact', cues: { how_much: 'schedule_fact' } },
  deductible: { def: 'cost_share', cues: { how_much: 'cost_share', is_covered: 'cost_share' } },
  restoration: { def: null, cues: { is_covered: 'is_covered', how_much: 'how_much' } },
  day_care: { def: null, cues: { is_covered: 'is_covered', how_much: 'how_much' } },
  pre_post: { def: 'how_much', cues: { how_much: 'how_much', is_covered: 'is_covered' } },
  ambulance: { def: 'how_much', cues: { how_much: 'how_much', is_covered: 'is_covered' } },
  period: { def: 'schedule_fact', cues: {  } },
  grace: { def: 'process', cues: { how_much: 'process', process: 'process' } },
  free_look: { def: 'process', cues: { how_much: 'process', process: 'process' } },
  ncb: { def: null, cues: {  }, low: 'mixed_holding_term' },
  cashless: { def: 'process', cues: { process: 'process', is_covered: 'process' } },
  pre_auth: { def: 'process', cues: { process: 'process', is_covered: 'process' } },
  intimation: { def: 'process', cues: { process: 'process', how_much: 'process' } },
  submit: { def: 'process', cues: { process: 'process', how_much: 'process' } },
  premium: { def: 'schedule_fact', cues: { how_much: 'schedule_fact' } },
  ayush: { def: null, cues: { is_covered: 'is_covered', how_much: 'how_much' } },
  mental: { def: null, cues: { is_covered: 'is_covered', how_much: 'how_much' } },
  portability: { def: 'process', cues: { process: 'process', is_covered: 'process' } },
  exclusion: { def: null, cues: {  }, low: 'scope_unresolved' },
});

// Words that tell what kind of answer the person wants.
export const ASK_CUES = deepFreeze({
  is_covered: [
    'covered', 'cover', 'covers', 'include', 'included', 'includes', 'allowed', 'available', 'payable', 'cover hai',
    'covered hai', 'milega', 'milegi', 'milta', 'milti', 'milte',
  ],
  how_much: [
    'how much', 'limit', 'limits', 'maximum', 'max', 'cap', 'capped', 'amount', 'how many days', 'kitna', 'kitni',
    'kitne', 'percentage', 'percent',
  ],
  waiting: [
    'waiting period', 'waiting periods', 'waiting', 'waiting time', 'wait', 'how long', 'after how long',
    'when can i claim',
  ],
  process: [
    'process', 'steps', 'how do i', 'how to', 'how can i', 'by when', 'deadline',
  ],
});

// Words and phrases that word accounting accepts as negation (they carry no meaning in the form; the negation signal reads them).
export const NEGATION_WORDS = deepFreeze([
  'nothing', 'non', 'couldnt', 'couldn\'t', 'shouldnt', 'shouldn\'t', 'wouldnt', 'wouldn\'t', 'hadnt', 'hadn\'t',
  'werent', 'weren\'t', 'aint', 'ain\'t', 'unrelated', 'nai', 'na', 'bagair', 'bagaer', 'wo', 'excluded', 'exclude',
  'excludes', 'exclusion', 'besides', 'barring', 'alawa', 'alava', 'siwa', 'siwaay', 'sivay', 'chhodkar', 'chodke',
  'nahee', 'nhin', 'naa', 'doesn', 'don', 'isn', 'wasn', 'aren', 'won', 'can', 'other than', 'but not', 'instead of',
  'apart from', 'save for', 'aside from', 'ke alawa', 'ke siva', 'not', 'no', 'never', 'without', 'nor', 'none',
  'isnt', 'isn\'t', 'doesnt', 'doesn\'t', 'dont', 'don\'t', 'didnt', 'didn\'t', 'hasnt', 'hasn\'t', 'havent',
  'haven\'t', 'wasnt', 'wasn\'t', 'arent', 'aren\'t', 'cant', 'can\'t', 'cannot', 'wont', 'won\'t', 'nahi', 'nahin',
  'nhi', 'mat', 'bina', 'except', 'excluding', 'unless', 'neither',
]);

// Tokens that set signals.negation (apostrophes removed before the check). Fail-safe: "can" and "no claim" both set it.
export const NEGATION_SIGNAL_WORDS = deepFreeze([
  'no', 'not', 'never', 'none', 'nothing', 'neither', 'nor', 'without', 'non', 'except', 'excluding', 'unless',
  'cannot', 'dont', 'doesnt', 'didnt', 'isnt', 'arent', 'wasnt', 'werent', 'wont', 'cant', 'couldnt', 'shouldnt',
  'wouldnt', 'havent', 'hasnt', 'hadnt', 'aint', 'unrelated', 'nahi', 'nahin', 'nhi', 'nai', 'na', 'mat', 'bina',
  'bagair', 'bagaer', 'wo', 'excluded', 'exclude', 'excludes', 'exclusion', 'besides', 'barring', 'alawa', 'alava',
  'siwa', 'siwaay', 'sivay', 'chhodkar', 'chodke', 'nahee', 'nhin', 'naa', 'नहीं', 'नही', 'न', 'मत', 'बिना', 'सिवा',
  'अलावा', 'doesn', 'don', 'isn', 'wasn', 'aren', 'won', 'can',
]);

// Phrases (words joined by single spaces) that set signals.negation.
export const NEGATION_SIGNAL_PHRASES = deepFreeze([
  'other than', 'but not', 'instead of', 'apart from', 'save for', 'aside from', 'ke alawa', 'ke siva',
]);

// Whole words that set signals.full_ask.
export const FULL_ASK_WORDS = deepFreeze([
  'full', 'fully', 'complete', 'completely', 'entire', 'entirely', 'whole', 'total', 'totally', 'poora', 'poori',
  'poore', 'pura', 'puri', 'pure', 'pora', 'sara', 'saara', 'saari', 'sampoorn', 'sampurna',
]);

// Whole words that set signals.amount_named (a digit of any script or the rupee sign sets it too).
export const AMOUNT_WORDS = deepFreeze([
  'rs', 'inr', 'rupees', 'rupee', 'rupaye', 'rupay', 'lakh', 'lakhs', 'lac', 'lacs', 'crore', 'crores', 'thousand',
  'hazar', 'hazaar', 'k',
]);

// Words that carry no meaning for the form.
export const FILLER_WORDS = deepFreeze([
  'a', 'an', 'the', 'is', 'are', 'am', 'was', 'were', 'be', 'been', 'do', 'does', 'did', 'i', 'me', 'my', 'mine',
  'we', 'us', 'our', 'it', 'its', 'this', 'that', 'there', 'of', 'for', 'in', 'on', 'at', 'to', 'by', 'from', 'with',
  'under', 'about', 'as', 'and', 'or', 'per', 'policy', 'plan', 'insurance', 'insurer', 'health', 'mediclaim',
  'please', 'kindly', 'tell', 'know', 'hi', 'hello', 'can', 'could', 'will', 'would', 'get', 'have', 'has', 'any',
  'also', 'what', 'whats', 'what\'s', 'when', 'treatment', 'treatments', 'surgery', 'surgeries', 'operation',
  'procedure', 'procedures', 'expenses', 'expense', 'charges', 'charge', 'cost', 'costs', 'bill', 'bills', 'disease',
  'diseases', 'illness', 'conditions', 'condition', 'period', 'days', 'day', 'kya', 'hai', 'hain', 'mera', 'meri',
  'mere', 'ka', 'ki', 'ke', 'ko', 'mein', 'se', 'bhi', 'toh', 'ye', 'yeh',
  'hota', 'hoti', 'hote', 'hoga', 'hogi', 'hoge', 'h', 'liye', 'lagta', 'lagti', 'lagte', 'lagega', 'rule', 'rules', 'benefit', 'benefits', 'facility', 'facilities', 'apply', 'applies', 'applicable', 'hospitalisation', 'hospitalization',
]);

// One relation word -> MEMBER_RELATIONSHIPS value (every alternative of FAMILY_RELATION_WORDS in chat-intent.js, except the address words).
export const RELATION_WORDS = deepFreeze({
  mother: [
    'mum', 'mummy', 'mom', 'mother', 'maa', 'amma', 'ammi', 'mataji',
  ],
  father: [
    'papa', 'dad', 'father', 'pitaji', 'abbu',
  ],
  spouse: [
    'wife', 'wifey', 'biwi', 'husband', 'hubby', 'pati', 'patni', 'missus', 'spouse',
  ],
  son: [
    'son', 'ladka',
  ],
  daughter: [
    'daughter', 'beti', 'ladki',
  ],
  sibling: [
    'brother', 'sister', 'sibling', 'behen', 'behan',
  ],
  in_law: [
    'mother-in-law', 'father-in-law', 'son-in-law', 'daughter-in-law', 'brother-in-law', 'sister-in-law',
    'mother in law', 'father in law', 'in-law', 'in law', 'saas', 'sasur', 'sasural',
  ],
  other: [
    'relative',
  ],
});

// Group words: more than one person, so the member is unresolved.
export const MULTI_MEMBER_WORDS = deepFreeze([
  'parents', 'parent', 'in-laws', 'in laws', 'kids', 'children', 'child',
]);

export const SELF_PHRASES = deepFreeze([
  'for me', 'for myself', 'myself', 'my own', 'mere liye', 'mujhe',
]);

export const ALL_MEMBER_PHRASES = deepFreeze([
  'all members', 'all of us', 'everyone', 'everybody', 'whole family', 'family', 'family members',
  'all family members',
]);

// Words of address in Hinglish ("bhai", "didi", "beta", "baba") that are also relation words: accounted, but they never resolve a member.
export const ADDRESS_WORDS = deepFreeze([
  'bhai', 'didi', 'beta', 'baba',
]);

// Words naming a person outside the household members: any hit makes the form incomplete (reason other_person).
export const OTHER_PERSON_WORDS = deepFreeze([
  'friend', 'friends', 'dost', 'doston', 'padosi', 'padosan', 'saheli', 'colleague', 'colleagues', 'nani', 'nana',
  'dadi', 'dada', 'neighbour', 'neighbor', 'cousin', 'uncle', 'aunt', 'aunty', 'grandfather', 'grandmother',
  'grandpa', 'grandma', 'grandson', 'granddaughter',
]);

export const HOLDING_ALL_PHRASES = deepFreeze([
  'all my policies', 'all policies', 'both policies', 'both plans', 'all plans', 'both', 'each policy',
  'every policy', 'policies', 'plans',
]);

// An ordinal or named policy: never a holding value in S3, so the form is incomplete (holding_named).
export const HOLDING_NAMED_WORDS = deepFreeze([
  'first policy', 'second policy', 'third policy', 'other policy', 'another policy', 'new policy', 'old policy',
  'previous policy', 'top up', 'top-up', 'super top up', 'super top-up', 'group policy', 'corporate policy',
  'employer policy', 'office policy',
]);

export const SETTING_PHRASES = deepFreeze({
  cashless: ['cashless'],
  reimbursement: ['reimburse', 'reimbursement', 'reimbursed'],
});

// Item phrase -> treatment category: the TREATMENT_CATEGORY words of claim-route-inputs.js plus the specific-wait words that have no category ("other").
export const ITEM_PHRASES = deepFreeze({
  'heart attack': 'cardiac',
  heart: 'cardiac',
  cardiac: 'cardiac',
  bypass: 'cardiac',
  angioplasty: 'cardiac',
  stent: 'cardiac',
  'knee replacement': 'joint_replacement',
  'hip replacement': 'joint_replacement',
  'joint replacement': 'joint_replacement',
  fracture: 'orthopaedic',
  ligament: 'orthopaedic',
  delivery: 'maternity',
  maternity: 'maternity',
  pregnancy: 'maternity',
  caesarean: 'maternity',
  diabetes: 'endocrine',
  diabetic: 'endocrine',
  thyroid: 'endocrine',
  cancer: 'cancer',
  chemotherapy: 'cancer',
  chemo: 'cancer',
  dialysis: 'renal',
  cataract: 'ophthalmic',
  gallbladder: 'digestive',
  hernia: 'digestive',
  appendix: 'digestive',
  dengue: 'infectious_disease',
  malaria: 'infectious_disease',
  typhoid: 'infectious_disease',
  covid: 'infectious_disease',
  skin: 'dermatology',
  cosmetic: 'cosmetic',
  stroke: 'neurology',
  knee: 'other',
  hysterectomy: 'other',
  piles: 'other',
  tonsil: 'other',
  tonsils: 'other',
  pregnant: 'maternity',
  'c-section': 'maternity',
  'c section': 'maternity',
  cesarean: 'maternity',
});

export const WAIT_CONDITION_BY_PHRASE = deepFreeze({
  cataract: 'cataract',
  hernia: 'hernia',
  'knee replacement': 'joint_replacement',
  'hip replacement': 'joint_replacement',
  'joint replacement': 'joint_replacement',
  hysterectomy: 'hysterectomy',
  piles: 'piles',
  tonsil: 'tonsil',
  tonsils: 'tonsil',
});

// ---- Signals: always computed from the person's own message, on every result, complete or not ----

const FULL_ASK_EXTRA = /\b100\s*(?:%|percent\b)|\bhundred\s+percent\b|\bin\s+full\b/i;
const EXTRA_NEGATION = /\b(?:except|excluding|unless|neither)\b/i;
const NEGATION_SIGNAL_SET = new Set(NEGATION_SIGNAL_WORDS);

// Same tokens as the negation check reads: apostrophes inside a word are deleted ("don't" -> "dont"), any other non-letter splits.
function negationTokens(raw) {
  return String(raw).normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/['\u2019\u2018`\u00b4\u02bc\u2032]/g, '').split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
}

/** True when the message carries any negation. Fail-safe by design: a false positive only makes a later answer cautious. */
export function negationSignal(raw) {
  const text = String(raw).normalize('NFKC');
  const words = negationTokens(text);
  const joined = ` ${words.join(' ')} `;
  return messageNegated(text) || EXTRA_NEGATION.test(text) || /(?<![a-z])w\/o(?![a-z])/i.test(text)
    || words.some(word => NEGATION_SIGNAL_SET.has(word)) || NEGATION_SIGNAL_PHRASES.some(phrase => joined.includes(` ${phrase} `));
}

// Accounting tokeniser: lowercase, curly quotes folded to ', every character outside a-z 0-9 ' - becomes a space, edge ' and - trimmed.
// One exception: letters ending in s' ("Sharmas'") keep the closing apostrophe, because it is the plural possessive the other-person check must see.
function tokens(message) {
  return String(message).normalize('NFKC').toLowerCase().replace(/[\u2018\u2019`\u00b4\u02bc\u2032]/g, "'").replace(/[^a-z0-9'-]+/g, ' ').split(' ')
    .map(word => {
      const front = word.replace(/^['-]+/, '');
      return /^[a-z]+s'$/.test(front) ? front : front.replace(/['-]+$/, '');
    }).filter(Boolean);
}

/** { negation, full_ask, amount_named } for one message. Every digit of any script counts as an amount (fail-safe, no exemptions). */
export function signalsOf(message) {
  const raw = String(message ?? '').normalize('NFKC');
  const words = tokens(raw);
  return Object.freeze({
    negation: negationSignal(raw),
    full_ask: words.some(word => FULL_ASK_WORDS.includes(word)) || FULL_ASK_EXTRA.test(raw),
    amount_named: /[\p{Nd}\u20b9]/u.test(raw) || words.some(word => AMOUNT_WORDS.includes(word)),
  });
}

// signalsOf itself may be what failed, so an internal error reports every signal as true.
const ERROR_SIGNALS = Object.freeze({ negation: true, full_ask: true, amount_named: true });

// ---- Phrase table: closed phrase -> tags ----

const TABLE = new Map();
const addPhrase = (phrase, tag) => {
  const key = phrase.toLowerCase();
  if (!TABLE.has(key)) TABLE.set(key, []);
  TABLE.get(key).push(tag);
};
for (const list of Object.values(TOPIC_PHRASES)) for (const phrase of list) addPhrase(phrase, { kind: 'topicword' });
for (const [ask, list] of Object.entries(ASK_CUES)) for (const phrase of list) addPhrase(phrase, { kind: 'ask', ask });
for (const phrase of NEGATION_WORDS) addPhrase(phrase, { kind: 'negation' });
for (const phrase of FILLER_WORDS) addPhrase(phrase, { kind: 'filler' });
for (const phrase of FULL_ASK_WORDS) addPhrase(phrase, { kind: 'full_ask' });
addPhrase('in full', { kind: 'full_ask' });
for (const [relation, list] of Object.entries(RELATION_WORDS)) for (const phrase of list) addPhrase(phrase, { kind: 'member', rel: relation });
for (const phrase of MULTI_MEMBER_WORDS) addPhrase(phrase, { kind: 'member_multi' });
for (const phrase of SELF_PHRASES) addPhrase(phrase, { kind: 'member', rel: 'self' });
for (const phrase of ALL_MEMBER_PHRASES) addPhrase(phrase, { kind: 'member_all' });
for (const phrase of OTHER_PERSON_WORDS) addPhrase(phrase, { kind: 'other_person', text: phrase });
for (const phrase of ADDRESS_WORDS) addPhrase(phrase, { kind: 'address' });
for (const phrase of HOLDING_ALL_PHRASES) addPhrase(phrase, { kind: 'holding_all' });
for (const phrase of HOLDING_NAMED_WORDS) addPhrase(phrase, { kind: 'holding_named' });
for (const [setting, list] of Object.entries(SETTING_PHRASES)) for (const phrase of list) addPhrase(phrase, { kind: 'setting', setting });
for (const [phrase, category] of Object.entries(ITEM_PHRASES)) addPhrase(phrase, { kind: 'item', category, text: phrase });
// Topic tags come from the product's own rules: a phrase carries every rule whose regex matches the phrase text alone.
for (const [phrase, list] of TABLE) TOPIC_RULES.forEach((rule, index) => { if (rule.pattern.test(phrase)) list.push({ kind: 'topic', rule: RULE_NAMES[index] }); });
const MAX_PHRASE_WORDS = Math.max(...[...TABLE.keys()].map(phrase => phrase.split(' ').length));

const SUBLIMIT_CATEGORY_BY_PHRASE = Object.fromEntries(Object.entries(SUBLIMIT_WORD_TO_CATEGORY).map(([word, category]) => [word.replace(/_/g, ' '), category]));

// ---- Form builders ----

function freezeForm(form) {
  Object.freeze(form.term_keys);
  Object.freeze(form.item);
  return Object.freeze(form);
}

const incompleteForm = signals => freezeForm({
  ask: 'other', term_keys: [], item: { category: 'none', text: '' }, member: 'unspecified', holding: 'unspecified', setting: 'unspecified', confidence: 'low', signals,
});
const incomplete = (signals, reason) => ({ form: incompleteForm(signals), reason });

const publish = (filled, path, extra = {}) => Object.freeze({ form: filled.form, reason: filled.reason, path, ...extra });

// Greedy longest-match over the phrase table starting at word i. A possessive ("wife's") counts as its base when the base is a closed phrase;
// otherwise it is a name or an unknown owner, which the other-person check reads.
function matchAt(words, index) {
  for (let size = Math.min(MAX_PHRASE_WORDS, words.length - index); size >= 1; size -= 1) {
    const phrase = words.slice(index, index + size).join(' ');
    if (TABLE.has(phrase)) return { size, list: TABLE.get(phrase), possessiveOther: false };
  }
  if (/'s$|s'$/.test(words[index])) {
    const base = words[index].replace(/'s$|'$/, '');
    if (TABLE.has(base)) return { size: 1, list: TABLE.get(base), possessiveOther: false };
    return { size: 0, list: null, possessiveOther: true };
  }
  return { size: 0, list: null, possessiveOther: false };
}

// Scan that skips what it cannot account for: used to find other-person words and own cues even when the word accounting fails.
function partialScan(message) {
  const words = tokens(message);
  const tags = [];
  let possessiveOther = false;
  for (let index = 0; index < words.length;) {
    const hit = matchAt(words, index);
    if (hit.list) { tags.push(...hit.list); index += hit.size; } else { possessiveOther = possessiveOther || hit.possessiveOther; index += 1; }
  }
  return { tags, possessiveOther };
}

// Topic rules hit by the whole message, with yielded rules dropped and sub_limit absorbing a named procedure.
function keptTopics(lower) {
  const hitIndexes = TOPIC_RULES.map((rule, index) => (rule.pattern.test(lower) ? index : -1)).filter(index => index >= 0);
  const ids = new Set(hitIndexes.map(index => TOPIC_RULES[index].id).filter(Boolean));
  let kept = hitIndexes.filter(index => !(TOPIC_RULES[index].yieldsTo ?? []).some(id => ids.has(id))).map(index => RULE_NAMES[index]);
  if (kept.includes('sub_limit')) kept = kept.filter(rule => rule !== 'specific');
  return { hitIndexes, kept };
}

const familiesOfRule = rule => {
  const spec = RULE_ASKS[rule];
  return spec.familyByAsk ? [...new Set(Object.values(spec.familyByAsk).flat())] : [...new Set(TOPIC_RULES[RULE_NAMES.indexOf(rule)].keys.map(key => FACT_KEY_TO_TERM_FAMILY[key]))];
};
const termFamilyOfKey = key => Object.entries(TERM_FAMILIES).find(([, keys]) => keys.includes(key))?.[0] ?? null;

function resolveWaitKey(itemPhrases) {
  const conditions = [...new Set(itemPhrases.map(phrase => WAIT_CONDITION_BY_PHRASE[phrase]).filter(Boolean))];
  return conditions.length === 1 ? `wait.specific.${conditions[0]}` : 'wait.specific';
}

// ---- Code fill ----

function codeFill(message) {
  const text = String(message ?? '').normalize('NFKC').trim();
  const signals = signalsOf(message);
  if (text === '') return incomplete(signals, 'empty');
  if (text.length > 200) return incomplete(signals, 'too_long');
  if (/[\p{L}\p{N}]/u.test(text.replace(/[\x00-\x7f]/g, ''))) return incomplete(signals, 'non_ascii');
  if (/\{\{|<[A-Z_]+_\d+>/.test(text)) return incomplete(signals, 'placeholder');
  // The tokeniser drops the rupee sign, so a bare one would vanish from a complete form: it is never accounted, like a digit or a money word.
  if (text.includes('\u20b9')) return incomplete(signals, 'unaccounted_word');
  const words = tokens(text);
  const tags = [];
  for (let index = 0; index < words.length;) {
    const hit = matchAt(words, index);
    if (!hit.list) return incomplete(signals, hit.possessiveOther ? 'other_person' : 'unaccounted_word');
    tags.push(...hit.list);
    index += hit.size;
  }
  if (tags.some(tag => tag.kind === 'other_person')) return incomplete(signals, 'other_person');
  // The topic rules are substring regexes, so "environmental" would hit /mental/. The rules hit by the whole message must equal the rules
  // the accounted phrases carry; any extra or missing rule means a word was read through a topic it does not name.
  const lower = text.toLowerCase();
  const { hitIndexes, kept } = keptTopics(lower);
  const hitNames = new Set(hitIndexes.map(index => RULE_NAMES[index]));
  const phraseRules = new Set(tags.filter(tag => tag.kind === 'topic').map(tag => tag.rule));
  if (hitNames.size !== phraseRules.size || [...hitNames].some(name => !phraseRules.has(name))) return incomplete(signals, 'topic_mismatch');
  if (hitNames.size === 0) return incomplete(signals, 'no_topic');
  const cues = new Set(tags.filter(tag => tag.kind === 'ask').map(tag => tag.ask));
  const items = [...new Map(tags.filter(tag => tag.kind === 'item').map(tag => [tag.category, tag])).values()];
  if (items.length > 1) return incomplete(signals, 'item_multi');
  const itemTag = items[0] ?? null;
  const itemPhrases = tags.filter(tag => tag.kind === 'item').map(tag => tag.text);
  let ask = null;
  const families = [];
  for (const rule of kept) {
    const spec = RULE_ASKS[rule];
    if (spec.low) return incomplete(signals, spec.low);
    let ruleAsk;
    if (cues.size === 0) {
      ruleAsk = spec.def;
      if (!ruleAsk) return incomplete(signals, 'no_ask');
    } else {
      const mapped = new Set();
      for (const cue of cues) {
        if (!Object.hasOwn(spec.cues, cue)) return incomplete(signals, 'ask_incompatible');
        mapped.add(spec.cues[cue]);
      }
      if (mapped.size > 1) return incomplete(signals, 'two_asks');
      [ruleAsk] = mapped;
    }
    if (ask && ask !== ruleAsk) return incomplete(signals, 'two_asks');
    ask = ruleAsk;
    const ruleFamilies = spec.familyByAsk ? spec.familyByAsk[ruleAsk] : familiesOfRule(rule);
    for (const family of ruleFamilies) if (!families.includes(family)) families.push(family);
  }
  const holdingFamilies = families.filter(family => family === 'holding');
  if (holdingFamilies.length && holdingFamilies.length !== families.length) return incomplete(signals, 'mixed_holding_term');
  const termKeys = [];
  for (const family of families) {
    if (family === 'holding') continue;
    if (family === 'wait.specific') {
      termKeys.push(resolveWaitKey(itemPhrases));
    } else if (family === 'sublimit') {
      const categories = [...new Set(itemPhrases.map(phrase => SUBLIMIT_CATEGORY_BY_PHRASE[phrase]).filter(Boolean))];
      if (categories.length !== 1) return incomplete(signals, 'scope_unresolved');
      termKeys.push(`sublimit.${categories[0]}`);
    } else if (TERM_FAMILIES[family]?.length === 1) {
      termKeys.push(TERM_FAMILIES[family][0]);
    } else {
      return incomplete(signals, 'scope_unresolved');
    }
  }
  if (termKeys.length > 3) return incomplete(signals, 'too_many_terms');
  const scoped = resolveScope(tags);
  if (scoped.reason) return incomplete(signals, scoped.reason);
  const form = freezeForm({
    ask, term_keys: termKeys, item: itemTag ? { category: itemTag.category, text: itemTag.text } : { category: 'none', text: '' },
    member: scoped.member, holding: scoped.holding, setting: scoped.setting, confidence: 'high', signals,
  });
  return { form, reason: null, rules: kept };
}

// Member, holding and setting from the accounted tags. Address words ("bhai") never set a member; "my", "I" and "me" alone never set self.
function resolveScope(tags) {
  if (tags.some(tag => tag.kind === 'member_multi')) return { reason: 'member_multi' };
  const relations = new Set(tags.filter(tag => tag.kind === 'member').map(tag => tag.rel));
  const all = tags.some(tag => tag.kind === 'member_all');
  let member = 'unspecified';
  if (tags.some(tag => tag.kind === 'address')) member = 'unspecified';
  else if (relations.size + (all ? 1 : 0) > 1) return { reason: 'member_multi' };
  else if (relations.size === 1) [member] = relations;
  else if (all) member = 'all';
  // An ordinal or named policy cannot be a holding value in S3.
  if (tags.some(tag => tag.kind === 'holding_named')) return { reason: 'holding_named' };
  const holding = tags.some(tag => tag.kind === 'holding_all') ? 'all' : 'unspecified';
  const settings = new Set(tags.filter(tag => tag.kind === 'setting').map(tag => tag.setting));
  if (settings.size > 1) return { reason: 'setting_multi' };
  return { member, holding, setting: settings.size ? [...settings][0] : 'unspecified' };
}

// ---- Question bank rescue (never overrides a complete code form) ----

const BANK_PHRASE_WORD_SETS = new Map(QUESTION_BANK.map(entry => [entry.id, entry.phrasings.map(phrasing => new Set(bankTokens(phrasing)))]));
// Only these code failures may be rescued by a bank hit: the words were not all accounted, not a decline-type or scope reason.
const BANK_RETRY_REASONS = new Set(['unaccounted_word', 'topic_mismatch', 'no_topic']);
const PRE_CHECK_REASONS = new Set(['empty', 'too_long', 'non_ascii', 'placeholder', 'error']);
const familiesOfKeys = keys => new Set(keys.map(key => FACT_KEY_TO_TERM_FAMILY[key]));

// Ask cues the person typed themselves (not the canonical question's).
function ownAskCues(message) {
  const own = new Set();
  const words = tokens(message);
  for (let index = 0; index < words.length; index += 1) {
    for (let size = MAX_PHRASE_WORDS; size >= 1; size -= 1) {
      for (const tag of TABLE.get(words.slice(index, index + size).join(' ')) ?? []) if (tag.kind === 'ask') own.add(tag.ask);
    }
  }
  return own;
}

function fillQuestionFormUnguarded(message) {
  const first = codeFill(message);
  // The pre-checks decide the result; a message that is empty, too long, non-ASCII or a placeholder is never scanned or looked up.
  if (PRE_CHECK_REASONS.has(first.reason)) return publish(first, 'code');
  // Another person's words anywhere in the message (accounted or not, any path) make the form incomplete, and the bank never rescues it.
  const scan = partialScan(message);
  if (scan.tags.some(tag => tag.kind === 'other_person') || scan.possessiveOther) return publish(incomplete(first.form.signals, 'other_person'), 'code');
  const hit = matchQuestion(message);
  if (first.reason === null) {
    // A bank hit on the same message must name every term family the code form uses (a holding-only form: the entry has a holding key).
    if (hit) {
      const bankFamilies = familiesOfKeys(hit.expect.factKeys);
      const codeFamilies = first.form.term_keys.length ? first.form.term_keys.map(termFamilyOfKey) : ['holding'];
      if (codeFamilies.some(family => !bankFamilies.has(family))) return publish(incomplete(first.form.signals, 'bank_disagrees'), 'code');
    }
    return publish(first, 'code');
  }
  // A digit or rupee sign never leaves a complete form, so the bank may not rescue a message that holds one (it would drop the number).
  if (!BANK_RETRY_REASONS.has(first.reason) || !hit || /[0-9\u20b9]/.test(String(message).normalize('NFKC'))) return publish(first, 'code');
  const signals = first.form.signals;
  const fail = reason => publish(incomplete(signals, reason), 'bank');
  const words = bankTokens(message);
  // Exact accounting is redone with the bank's own tokens: the bank matcher tolerates one-edit typos, which are never accepted here.
  if (!BANK_PHRASE_WORD_SETS.get(hit.id).some(set => words.every(word => set.has(word)))) return fail('bank_inexact');
  const viaCanonical = codeFill(hit.canonical);
  if (viaCanonical.reason !== null) return fail('bank_canonical_incomplete');
  if (BANK_FOLD_WORDS.test(String(message).toLowerCase())) return fail('bank_fold_word');
  const own = ownAskCues(message);
  const rules = viaCanonical.rules;
  if (own.size === 0 && !rules.every(rule => RULE_ASKS[rule].def === viaCanonical.form.ask)) return fail('bank_no_cue');
  for (const cue of own) if (!rules.some(rule => RULE_ASKS[rule].cues[cue] === viaCanonical.form.ask)) return fail('bank_ask_mismatch');
  const form = freezeForm({ ...viaCanonical.form, signals, member: 'unspecified', holding: 'unspecified' });
  return publish({ form, reason: null }, 'bank', { bank: hit.id });
}

/**
 * Code fill. Returns { form, reason, path } (plus `bank` on a question-bank result). reason is null exactly when the form is complete.
 * Never throws: an internal error returns the incomplete form with reason 'error' and every signal true.
 */
export function fillQuestionForm(message) {
  try {
    return fillQuestionFormUnguarded(message);
  } catch {
    return publish(incomplete(ERROR_SIGNALS, 'error'), 'code');
  }
}

// ---- Model hint reader ----

const HINT_FIELDS = ['member', 'holding', 'setting'];

function readModelFormUnguarded(hint, message) {
  const code = fillQuestionFormUnguarded(message);
  const signals = code.form.signals;
  // A hint holding of "unspecified" never counts as a mismatch: the model has nothing to disagree with.
  const mismatches = form => (hint ? HINT_FIELDS.filter(field => hint[field] !== undefined && hint[field] !== form[field] && !(field === 'holding' && hint[field] === 'unspecified')) : []);
  const result = (filled, path, hintMismatch, extra = {}) => Object.freeze({ ...filled, ...extra, path, hintMismatch: Object.freeze(hintMismatch) });
  if (code.reason === null) return result(code, 'code', mismatches(code.form));
  // An other-person word ends the read: no model hint can rescue it.
  if (code.reason === 'other_person') return result(code, 'code', []);
  const out = reason => result(incomplete(signals, reason), 'model', []);
  if (!hint) return out('no_model_form');
  if (hint.confidence !== 'high') return out('model_low');
  if (hint.ask === 'other') return out('model_other');
  const { hitIndexes, kept } = keptTopics(String(message).normalize('NFKC').toLowerCase());
  if (kept.length === 0) return out('model_no_code_topic');
  for (const rule of kept) if (RULE_ASKS[rule].low) return out(RULE_ASKS[rule].low);
  const hintFamilies = hint.term_keys.map(termFamilyOfKey);
  const onlyHolding = kept.every(rule => familiesOfRule(rule).every(family => family === 'holding'));
  if (onlyHolding) {
    if (hint.term_keys.length || hint.ask !== 'schedule_fact') return out('model_family_mismatch');
  } else {
    if (hint.term_keys.length === 0) return out('model_family_mismatch');
    if (hintFamilies.some(family => !kept.some(rule => familiesOfRule(rule).includes(family)))) return out('model_family_mismatch');
    if (kept.some(rule => !familiesOfRule(rule).some(family => hintFamilies.includes(family)))) return out('model_drops_topic');
  }
  for (const rule of kept) {
    const spec = RULE_ASKS[rule];
    if (hint.ask !== spec.def && !Object.values(spec.cues).includes(hint.ask)) return out('model_ask_incompatible');
    if (spec.familyByAsk) {
      const wanted = spec.familyByAsk[hint.ask];
      const mine = hintFamilies.filter(family => familiesOfRule(rule).includes(family));
      if (!wanted || mine.length !== wanted.length || mine.some(family => !wanted.includes(family))) return out('model_ask_incompatible');
    }
  }
  const { tags, possessiveOther } = partialScan(message);
  // Every ask cue the person typed must map to the hint ask under some topic the message hits (before yields).
  const hitNames = hitIndexes.map(index => RULE_NAMES[index]);
  for (const cue of new Set(tags.filter(tag => tag.kind === 'ask').map(tag => tag.ask))) {
    if (!hitNames.some(rule => RULE_ASKS[rule].cues[cue] === hint.ask)) return out('model_cue_mismatch');
  }
  const itemPhrases = tags.filter(tag => tag.kind === 'item').map(tag => tag.text);
  for (const key of hint.term_keys) {
    if (key.startsWith('excl.')) return out('scope_unresolved');
    if (key.startsWith('wait.specific') && key !== resolveWaitKey(itemPhrases)) return out('model_scope_mismatch');
    if (key.startsWith('sublimit.')) {
      const categories = [...new Set(itemPhrases.map(phrase => SUBLIMIT_CATEGORY_BY_PHRASE[phrase]).filter(Boolean))];
      if (categories.length !== 1) return out('scope_unresolved');
      if (key !== `sublimit.${categories[0]}`) return out('model_scope_mismatch');
    }
  }
  const items = [...new Map(tags.filter(tag => tag.kind === 'item').map(tag => [tag.category, tag])).values()];
  if (items.length > 1) return out('item_multi');
  if (items.length === 1 && hint.item_category !== items[0].category) return out('model_item_unverified');
  if (items.length === 0 && hint.item_category !== 'none') return out('model_item_unverified');
  if (tags.some(tag => tag.kind === 'member_multi')) return out('member_multi');
  if (tags.some(tag => tag.kind === 'other_person') || possessiveOther) return out('other_person');
  const scoped = resolveScope(tags);
  if (scoped.reason) return out(scoped.reason);
  const form = freezeForm({
    ask: hint.ask, term_keys: [...hint.term_keys], item: items[0] ? { category: items[0].category, text: items[0].text } : { category: 'none', text: '' },
    member: scoped.member, holding: scoped.holding, setting: scoped.setting, confidence: 'high', signals,
  });
  return result({ form, reason: null }, 'model', mismatches(form));
}

/**
 * Model hint reader. `hint` is the value readRouteForm returns, or null. Returns { form, reason, path, hintMismatch }.
 * A model hint only ever confirms what the message's own words already support; member, holding and setting always come from the message.
 * Never throws: an internal error returns the incomplete form with reason 'error' and every signal true.
 */
export function readModelForm(hint, message) {
  try {
    return readModelFormUnguarded(hint, message);
  } catch {
    return Object.freeze({ ...incomplete(ERROR_SIGNALS, 'error'), path: 'model', hintMismatch: Object.freeze([]) });
  }
}
