// Question form (TPR W6a): turns one chat message into a closed-enum form that a single verdict engine can read, using code only.
// Why it exists: S3 fills the form by code with no new model call. A form is complete only when every word of the message is accounted
// for by a closed list; anything code cannot fully account for is an incomplete form (ask "other", reason set), never a guess.
// Pure module: no I/O, no logging, no model call, no clock, no randomness. Every exported function never throws.
// Nothing in src calls these functions yet (the router form fields land in a later slice).
// Wording lists are copies of W6-design.md L9 plus W6b-design.md section 4, as trimmed by the W6b adversarial pass, plus the seven TPR-RG1 filler words (docs/build/evals/TPR-RG1.md); tests/question-form.test.mjs drift-checks them against the product's own lists.

import {
  TOPIC_RULES, isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion, schedulePointerAnswer,
} from '../insurance-rules/chat-intent.js';
import { isHistoryQuestion, scopeDecline } from '../insurance-rules/chat-router.js';
import { messageNegated } from '../insurance-rules/condition-link.js';
import { generalDecline } from '../insurance-rules/general-decline.js';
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
  'koi', 'hamara', 'hamari', 'hamare', 'humara', 'humari', 'humare',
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
  csection: 'maternity',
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

// ---- Word coverage (EB-A2c): flag-gated closed additions, read only when QUESTION_FORM_WORD_COVERAGE_ENABLED is exactly 'true' ----
// WHY a second table and not longer base lists: with the flag off every input must give the byte-identical result it gives today, and the
// drift tests pin the base lists. Each addition below is a whole closed phrase. A context word ("before", "after", "paid", "section") only
// appears inside a phrase that also names its topic or its payer, never as a free filler word. Every topic phrase here must match its
// chat-intent.js TOPIC_RULES regex on its own (the same drift check as TOPIC_PHRASES), so no topic rule changes.

export const WORD_COVERAGE_FLAG = 'QUESTION_FORM_WORD_COVERAGE_ENABLED';
export const wordCoverageEnabled = env => env?.[WORD_COVERAGE_FLAG] === 'true';

// Extra topic phrases per topic rule (each must match its rule regex alone).
export const COVERAGE_TOPIC_PHRASES = deepFreeze({
  pre_post: [
    'tests before admission', 'medicines before admission', 'tests after discharge', 'medicines after discharge',
  ],
  initial: [
    'first waiting period', 'first waiting', 'covered immediately after buying',
    'initial waiting period after the policy starts', 'initial waiting period after policy starts',
    'initial waiting period after the policy start', 'initial waiting period after buying',
  ],
  waiting: [
    'waiting periods section', 'waiting period section', 'list all the waiting periods', 'list all waiting periods',
    'list the waiting periods', 'all the waiting periods',
  ],
  specific: [
    'tonsillectomy',
  ],
  restoration: [
    'restored after a claim', 'restore after a claim', 'reinstated after a claim',
  ],
  period: [
    'policy year start', 'policy year starts', 'policy year begin', 'policy year begins', 'till when am i covered',
    'until when am i covered', 'till when are we covered', 'until when are we covered',
  ],
  grace: [
    'grace period for renewal', 'grace period at renewal', 'grace period on renewal', 'renewal grace period',
  ],
});

// Phrases that name both grace and renewal: the renewal words name which grace period, so the period rule adds no keys (one closed list).
export const COVERAGE_YIELD_PHRASES = deepFreeze({
  'grace period for renewal': 'period', 'grace period at renewal': 'period', 'grace period on renewal': 'period',
  'renewal grace period': 'period',
});

// Extra ask cues. is_covered: passive "paid" and "does the policy pay" name the insurer as payer (never "do I pay", which is out-of-pocket).
export const COVERAGE_ASK_CUES = deepFreeze({
  is_covered: [
    'expenses paid', 'expense paid', 'charges paid', 'costs paid', 'is paid', 'are paid', 'paid by the policy',
    'paid by this policy', 'paid by my policy', 'paid by the plan', 'paid by my plan', 'paid by the insurer',
    'does the policy pay', 'does my policy pay', 'does the plan pay', 'does my plan pay', 'will the policy pay',
    'will my policy pay', 'does the insurer pay', 'will the insurer pay',
  ],
  how_much: [
    'kitne din', 'kitne dino',
  ],
  waiting: [
    'how many months', 'how many years', 'kitne mahine', 'kitne saal',
  ],
  process: [
    'how soon must i', 'how soon should i', 'how soon do i', 'within how many days must i', 'within how many days should i',
    'within how many days do i',
  ],
});

// Waiting cues that already carry "until it is covered": an is_covered cue in the same message is part of the same ask, not a second ask.
export const COVERAGE_WAIT_COVER_CUES = deepFreeze([
  'how long before', 'wait before', 'kab cover hoga', 'kab cover hogi', 'kab se cover hoga', 'kab se cover hogi',
]);

// A waiting cue that only asks for a length ("how long"), read on these rules as the rule's own length ask.
export const COVERAGE_DURATION_CUES = deepFreeze(['how long']);
export const COVERAGE_DURATION_ASKS = deepFreeze({
  pre_post: 'how_much', grace: 'process', free_look: 'process', submit: 'process', intimation: 'process',
});

// One-rule messages whose cues are exactly how_much and is_covered read as how_much ("how many days ... are covered") on a rule that maps
// both to themselves. Computed from RULE_ASKS so a rule whose is_covered means something else (copay, cashless) never merges.
export const COVERAGE_MERGE_RULES = deepFreeze(Object.keys(RULE_ASKS).filter(rule => RULE_ASKS[rule].cues.how_much === 'how_much' && RULE_ASKS[rule].cues.is_covered === 'is_covered'));

// A default ask for a rule whose base default is null. blockedBy: topic phrases naming a state, not the benefit ("is my sum insured
// exhausted"); blockedWords: words that turn it into a question about what already happened ("was my sum insured restored"), which is a
// claim-status question, not a benefit question.
export const COVERAGE_DEFAULT_ASKS = deepFreeze({
  restoration: {
    // "policy", "plan" and their plurals turn the ask into reviving or recharging a lapsed policy ("restore my policy benefits").
    // "can" does the same unless the message names the sum insured ("can the sum insured be reinstated" is a benefit question).
    ask: 'is_covered', blockedBy: ['exhausted'], blockedWords: ['was', 'were', 'has', 'have', 'had', 'been', 'did', 'policy', 'plan', 'policies', 'plans'],
    blockedWithoutSumInsured: ['can'],
    // The default needs the benefit named: "restore my policy" or "reinstate my policy" means reviving a lapsed policy, not the benefit.
    anchors: ['sum insured', 'benefit', 'benefits'],
  },
});

// A payer cue (COVERAGE_ASK_CUES.is_covered) next to one of these words asks whether a past bill was paid: a claim-status question, never
// a cover question, so the form stays incomplete.
export const COVERAGE_PAYER_PAST_WORDS = deepFreeze(['was', 'were', 'has', 'have', 'had', 'been', 'did']);

// Phrases that read one rule on their own and so drop any named condition (a PED or specific wait, the policy end date): they complete
// only when the message names no item.
export const COVERAGE_NO_ITEM_PHRASES = deepFreeze([
  'covered immediately after buying', 'policy year start', 'policy year starts', 'policy year begin', 'policy year begins',
  'till when am i covered', 'until when am i covered', 'till when are we covered', 'until when are we covered',
]);

// Bare passive payer cues: next to a possessive they name the person's own bill, which is a claim-status ask.
export const COVERAGE_BARE_PAYER_PHRASES = deepFreeze(['expenses paid', 'expense paid', 'charges paid', 'costs paid', 'is paid', 'are paid']);
export const COVERAGE_POSSESSIVE_WORDS = deepFreeze(['my', 'our', 'mera', 'meri', 'mere', 'hamara', 'hamari', 'hamare']);

// Fillers that need a guard: "i mean" takes back an earlier ask, so two kept rules cannot be read; "claim documents" and "claim papers"
// ask for a document list, read only on the claim-process rules; the claims phrases point at claim history when the verb is past tense.
export const COVERAGE_CORRECTION_FILLERS = deepFreeze(['i mean']);
export const COVERAGE_DOCUMENT_FILLERS = deepFreeze(['claim documents', 'claim papers']);
export const COVERAGE_DOCUMENT_RULES = deepFreeze(['submit', 'intimation']);
export const COVERAGE_CLAIMS_FILLERS = deepFreeze(['to my claims', 'to our claims', 'on my claims', 'on our claims']);

// Extra words and phrases that carry no meaning for the form.
export const COVERAGE_FILLER_PHRASES = deepFreeze([
  'i mean', 'is there one', 'inpatient', 'in-patient', 'inpatient care', 'in-patient care', 'inpatient treatment',
  'in-patient treatment', 'claim documents', 'claim papers', 'to my claims', 'to our claims', 'on my claims', 'on our claims',
  'policy wording', 'summarise', 'summarize', 'illnesses', 'bimari', 'beemari',
]);

// Extra item phrases (category values of ITEM_PHRASES) and wait conditions.
export const COVERAGE_ITEM_PHRASES = deepFreeze({ childbirth: 'maternity', tonsillectomy: 'other' });
// An item phrase that completes only when this rule is kept ("ICU for childbirth" would carry a maternity item with no maternity term).
export const COVERAGE_ITEM_NEEDS_RULE = deepFreeze({ childbirth: 'maternity' });
export const COVERAGE_WAIT_CONDITION_BY_PHRASE = deepFreeze({ tonsillectomy: 'tonsil' });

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

// The base table and the word-coverage table are built by the same steps; the coverage table adds the COVERAGE_* lists before the topic
// tags are attached, so its topic tags also come only from the product's own rules.
function buildTable(coverage) {
  const table = new Map();
  const addPhrase = (phrase, tag) => {
    const key = phrase.toLowerCase();
    if (!table.has(key)) table.set(key, []);
    table.get(key).push(tag);
  };
  const topicTag = phrase => (coverage ? { kind: 'topicword', text: phrase, ...(COVERAGE_NO_ITEM_PHRASES.includes(phrase) ? { noItem: true } : {}) } : { kind: 'topicword' });
  for (const list of Object.values(TOPIC_PHRASES)) for (const phrase of list) addPhrase(phrase, topicTag(phrase));
  for (const [ask, list] of Object.entries(ASK_CUES)) {
    for (const phrase of list) addPhrase(phrase, coverage && COVERAGE_DURATION_CUES.includes(phrase) ? { kind: 'ask', ask, duration: true } : { kind: 'ask', ask });
  }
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
  if (coverage) {
    // A coverage phrase holding the word "waiting" also carries the waiting ask, as the base phrase "waiting period" does, so a second
    // topic in the same message still meets a waiting ask ("what is in the waiting periods section and is maternity covered" stays two asks).
    for (const list of Object.values(COVERAGE_TOPIC_PHRASES)) {
      for (const phrase of list) {
        addPhrase(phrase, topicTag(phrase));
        if (phrase.split(' ').includes('waiting')) addPhrase(phrase, { kind: 'ask', ask: 'waiting' });
      }
    }
    for (const [phrase, rule] of Object.entries(COVERAGE_YIELD_PHRASES)) addPhrase(phrase, { kind: 'yield', rule });
    for (const [ask, list] of Object.entries(COVERAGE_ASK_CUES)) for (const phrase of list) addPhrase(phrase, ask === 'is_covered' ? { kind: 'ask', ask, payer: true, ...(COVERAGE_BARE_PAYER_PHRASES.includes(phrase) ? { bare: true } : {}) } : { kind: 'ask', ask });
    for (const phrase of COVERAGE_WAIT_COVER_CUES) addPhrase(phrase, { kind: 'ask', ask: 'waiting', absorbsCover: true });
    for (const phrase of COVERAGE_FILLER_PHRASES) {
      addPhrase(phrase, {
        kind: 'filler',
        ...(COVERAGE_CORRECTION_FILLERS.includes(phrase) ? { correction: true } : {}),
        ...(COVERAGE_DOCUMENT_FILLERS.includes(phrase) ? { documents: true } : {}),
        ...(COVERAGE_CLAIMS_FILLERS.includes(phrase) ? { claims: true } : {}),
      });
    }
    for (const [phrase, category] of Object.entries(COVERAGE_ITEM_PHRASES)) addPhrase(phrase, { kind: 'item', category, text: phrase });
  }
  // Topic tags come from the product's own rules: a phrase carries every rule whose regex matches the phrase text alone.
  for (const [phrase, list] of table) TOPIC_RULES.forEach((rule, index) => { if (rule.pattern.test(phrase)) list.push({ kind: 'topic', rule: RULE_NAMES[index] }); });
  return { table, maxWords: Math.max(...[...table.keys()].map(phrase => phrase.split(' ').length)) };
}

const BASE_TABLE = buildTable(false);
const COVERAGE_TABLE = buildTable(true);
const TABLE = BASE_TABLE.table;
const MAX_PHRASE_WORDS = BASE_TABLE.maxWords;
const WAIT_CONDITIONS_COVERAGE = Object.freeze({ ...WAIT_CONDITION_BY_PHRASE, ...COVERAGE_WAIT_CONDITION_BY_PHRASE });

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
function matchAt(words, index, tab = BASE_TABLE) {
  for (let size = Math.min(tab.maxWords, words.length - index); size >= 1; size -= 1) {
    const phrase = words.slice(index, index + size).join(' ');
    if (tab.table.has(phrase)) return { size, list: tab.table.get(phrase), possessiveOther: false };
  }
  if (/'s$|s'$/.test(words[index])) {
    const base = words[index].replace(/'s$|'$/, '');
    if (tab.table.has(base)) return { size: 1, list: tab.table.get(base), possessiveOther: false };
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

function resolveWaitKey(itemPhrases, conditionsByPhrase = WAIT_CONDITION_BY_PHRASE) {
  const conditions = [...new Set(itemPhrases.map(phrase => conditionsByPhrase[phrase]).filter(Boolean))];
  return conditions.length === 1 ? `wait.specific.${conditions[0]}` : 'wait.specific';
}

// The cue asks one rule reads (word coverage only): a duration cue on a COVERAGE_DURATION_ASKS rule reads as that rule's length ask.
function coverageRuleCues(rule, cueTags) {
  const durationAsk = COVERAGE_DURATION_ASKS[rule];
  const waitingTags = cueTags.filter(tag => tag.ask === 'waiting');
  const durationOnly = durationAsk && waitingTags.length > 0 && waitingTags.every(tag => tag.duration === true);
  return new Set(cueTags.map(tag => (durationOnly && tag.ask === 'waiting' ? { mapped: durationAsk } : tag.ask)).map(cue => (typeof cue === 'string' ? cue : `=${cue.mapped}`)));
}

// ---- Code fill ----

function codeFill(message, coverage = false) {
  const tab = coverage ? COVERAGE_TABLE : BASE_TABLE;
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
  const hitLists = [];
  for (let index = 0; index < words.length;) {
    const hit = matchAt(words, index, tab);
    if (!hit.list) return incomplete(signals, hit.possessiveOther ? 'other_person' : 'unaccounted_word');
    tags.push(...hit.list);
    hitLists.push(hit.list);
    index += hit.size;
  }
  if (tags.some(tag => tag.kind === 'other_person')) return incomplete(signals, 'other_person');
  // The topic rules are substring regexes, so "environmental" would hit /mental/. The rules hit by the whole message must equal the rules
  // the accounted phrases carry; any extra or missing rule means a word was read through a topic it does not name.
  const lower = text.toLowerCase();
  const { hitIndexes, kept: keptRules } = keptTopics(lower);
  const hitNames = new Set(hitIndexes.map(index => RULE_NAMES[index]));
  const phraseRules = new Set(tags.filter(tag => tag.kind === 'topic').map(tag => tag.rule));
  if (hitNames.size !== phraseRules.size || [...hitNames].some(name => !phraseRules.has(name))) return incomplete(signals, 'topic_mismatch');
  if (hitNames.size === 0) return incomplete(signals, 'no_topic');
  // Word coverage: a closed yield phrase ("grace period for renewal") names which rule adds no keys.
  // The yield holds only when every word that reads the rule sits inside a yield phrase: a second period word ("when does the policy
  // expire") is a real period ask the yield must not drop.
  const yielded = new Set(tags.filter(tag => tag.kind === 'yield').map(tag => tag.rule));
  for (const rule of [...yielded]) {
    const loose = hitLists.some(list => !list.some(tag => tag.kind === 'yield' && tag.rule === rule) && list.some(tag => tag.kind === 'topic' && tag.rule === rule));
    if (loose) yielded.delete(rule);
  }
  const kept = coverage ? keptRules.filter(rule => !yielded.has(rule)) : keptRules;
  let cueTags = tags.filter(tag => tag.kind === 'ask');
  // Word coverage: a payer phrase in a past-tense question asks about a bill already paid (claim status).
  // A claims filler ("on my claims") is the same claim-history ask when the verb is past tense.
  if (coverage && (cueTags.some(tag => tag.payer) || tags.some(tag => tag.claims)) && COVERAGE_PAYER_PAST_WORDS.some(word => words.includes(word))) return incomplete(signals, 'unaccounted_word');
  // A bare passive payer cue next to a possessive names the person's own bill.
  if (coverage && cueTags.some(tag => tag.bare) && COVERAGE_POSSESSIVE_WORDS.some(word => words.includes(word))) return incomplete(signals, 'unaccounted_word');
  // Word coverage: "how long before X is covered" is one waiting ask; its is_covered word is part of it. Each absorbing cue takes at most
  // one is_covered cue, so a second "is X covered" ask stays and gives two asks as base does.
  if (coverage) {
    let absorbable = cueTags.filter(tag => tag.absorbsCover).length;
    cueTags = cueTags.filter(tag => {
      if (tag.ask === 'is_covered' && absorbable > 0) { absorbable -= 1; return false; }
      return true;
    });
  }
  if (coverage && tags.some(tag => tag.correction) && kept.length > 1) return incomplete(signals, 'two_asks');
  if (coverage && tags.some(tag => tag.documents) && !kept.every(rule => COVERAGE_DOCUMENT_RULES.includes(rule))) return incomplete(signals, 'ask_incompatible');
  const cues = new Set(cueTags.map(tag => tag.ask));
  const items = [...new Map(tags.filter(tag => tag.kind === 'item').map(tag => [tag.category, tag])).values()];
  if (items.length > 1) return incomplete(signals, 'item_multi');
  const itemTag = items[0] ?? null;
  const itemPhrases = tags.filter(tag => tag.kind === 'item').map(tag => tag.text);
  if (coverage && itemTag && itemTag.category !== 'none' && tags.some(tag => tag.noItem)) return incomplete(signals, 'scope_unresolved');
  if (coverage && itemPhrases.some(phrase => COVERAGE_ITEM_NEEDS_RULE[phrase] && !kept.includes(COVERAGE_ITEM_NEEDS_RULE[phrase]))) return incomplete(signals, 'scope_unresolved');
  const topicWords = new Set(tags.filter(tag => tag.kind === 'topicword' && tag.text).map(tag => tag.text));
  let ask = null;
  const families = [];
  for (const rule of kept) {
    const spec = RULE_ASKS[rule];
    if (spec.low) return incomplete(signals, spec.low);
    let ruleAsk;
    const ruleCues = coverage ? coverageRuleCues(rule, cueTags) : cues;
    if (ruleCues.size === 0) {
      ruleAsk = spec.def;
      const extra = coverage ? COVERAGE_DEFAULT_ASKS[rule] : undefined;
      if (!ruleAsk && extra && !extra.blockedBy.some(phrase => topicWords.has(phrase)) && !extra.blockedWords.some(word => words.includes(word))
        && !(extra.blockedWithoutSumInsured.some(word => words.includes(word)) && !` ${words.join(' ')} `.includes(' sum insured '))
        && extra.anchors.some(anchor => ` ${words.join(' ')} `.includes(` ${anchor} `))) ruleAsk = extra.ask;
      if (!ruleAsk) return incomplete(signals, 'no_ask');
    } else {
      const mapped = new Set();
      for (const cue of ruleCues) {
        if (cue.startsWith('=')) { mapped.add(cue.slice(1)); continue; }
        if (!Object.hasOwn(spec.cues, cue)) return incomplete(signals, 'ask_incompatible');
        mapped.add(spec.cues[cue]);
      }
      // Word coverage: one rule, cues exactly how_much and is_covered, on a rule mapping both to themselves -> how_much.
      if (coverage && !signals.negation && mapped.size === 2 && mapped.has('how_much') && mapped.has('is_covered') && kept.length === 1 && COVERAGE_MERGE_RULES.includes(rule)) {
        mapped.delete('is_covered');
      }
      if (mapped.size > 1) return incomplete(signals, 'two_asks');
      [ruleAsk] = mapped;
    }
    if (ask && ask !== ruleAsk) return incomplete(signals, 'two_asks');
    ask = ruleAsk;
    const ruleFamilies = spec.familyByAsk ? spec.familyByAsk[ruleAsk] : familiesOfRule(rule);
    if (coverage && !ruleFamilies) return incomplete(signals, 'ask_incompatible');
    for (const family of ruleFamilies) if (!families.includes(family)) families.push(family);
  }
  const holdingFamilies = families.filter(family => family === 'holding');
  if (holdingFamilies.length && holdingFamilies.length !== families.length) return incomplete(signals, 'mixed_holding_term');
  const termKeys = [];
  for (const family of families) {
    if (family === 'holding') continue;
    if (family === 'wait.specific') {
      termKeys.push(coverage ? resolveWaitKey(itemPhrases, WAIT_CONDITIONS_COVERAGE) : resolveWaitKey(itemPhrases));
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

function fillQuestionFormUnguarded(message, coverage = false) {
  // Word coverage widens only this first code read. The other-person scan, the bank rescue (its canonical read and the own-cue scan) and
  // the model hint reader stay on the base table, so every rescue keeps its current guard.
  const first = codeFill(message, coverage);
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
 * Code fill (word coverage on only when options.env.QUESTION_FORM_WORD_COVERAGE_ENABLED is exactly "true"). Returns { form, reason, path } (plus `bank` on a question-bank result). reason is null exactly when the form is complete.
 * Never throws: an internal error returns the incomplete form with reason 'error' and every signal true.
 */
export function fillQuestionForm(message, options = {}) {
  try {
    return fillQuestionFormUnguarded(message, wordCoverageEnabled(options?.env));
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

// ---- Which-policy question (TPR W6d) ----
// "Which policy covers knee replacement?", "kaunsi policy mein cataract ke liye cashless milega": one question asking which of the household's own
// policies covers, or is cashless for, exactly one named treatment or benefit.
// WHY a whole-question grammar and not a word bag: the same words also make other questions ("Which treatments does my policy cover?", "Is knee
// replacement covered in my policy?"). The topic, the family member and the words that ask "which policy" are
// first replaced by marks, then the complete sentence must equal one of the closed shapes below. A word, order or joiner that is not listed refuses, so there is no open slot and no list of forbidden words.
// Nothing here changes fillQuestionForm or readModelForm: this is a separate export that shares only word lists with them.

export const WHICH_POLICY_VERSION = 'which-policy/v2';
export const WHICH_POLICY_ASKS = deepFreeze(['cover', 'cashless']);
export const WHICH_POLICY_MEMBERS = deepFreeze([...new Set([...Object.keys(RELATION_WORDS).filter(relation => relation !== 'other'), 'self', 'all', 'several', 'unspecified'])]);
export const WHICH_POLICY_REASONS = deepFreeze([
  'empty', 'too_long', 'bad_character', 'declined', 'other_person', 'not_which_policy', 'no_topic', 'two_topics', 'two_members', 'shape', 'error',
]);

// Exact misspellings only. Every key is not a word of English or of Hinglish. "polices" is a real verb form, so it is not folded.
export const WHICH_POLICY_TYPOS = deepFreeze({
  which: ['wich', 'whcih', 'whihc', 'wihch', 'whch', 'whitch', 'hwich', 'wch', 'whic', 'whichh'],
  policy: ['polcy', 'polciy', 'pollicy', 'plicy', 'poilcy', 'policey', 'polocy', 'poicy', 'polci', 'polisy', 'ploicy', 'poliy', 'plcy', 'pollcy', 'policiy'],
  policies: ['policys', 'polcies', 'polocies', 'polycies', 'pollicies', 'policis', 'plcies', 'plcys', 'policeis'],
  insurance: ['insurence', 'insurace', 'insurnce'],
  insurances: ['insurences', 'insuraces'],
  covers: ['covrs', 'coveres', 'cvoers', 'covres', 'cvrs'],
  cover: ['covr', 'cvoer', 'coevr', 'cvr'],
  covered: ['coverd', 'covred', 'coverred'],
  cashless: ['cashles', 'cashlss', 'cashelss', 'cashlees', 'casless', 'cashlass', 'cahsless', 'cashlesss', 'kashless'],
  should: ['shoud', 'shuld', 'shoudl', 'shold'],
  replacement: ['replacment', 'replacemnt', 'replacemant', 'replasment', 'replacemet', 'repalcement'],
  knee: ['knne', 'kneee'],
  maternity: ['matarnity', 'maternty', 'maternaty', 'meternity', 'matrnity', 'maternety'],
  cataract: ['catract', 'cateract', 'catarct', 'cataratc', 'cattaract', 'catarat'],
  hernia: ['harnia', 'hernea', 'hernai', 'herniya'],
  dialysis: ['dialisis', 'dialysys', 'dyalisis', 'dylasis', 'dialisys', 'dialyis'],
  angioplasty: ['angioplsty', 'angeoplasty', 'angiplasty', 'angioplasti', 'angoplasty'],
  ambulance: ['ambulence', 'amblance', 'ambulanc', 'ambulace', 'ambulnce'],
  delivery: ['delivry', 'dilevery', 'delivary', 'dilivery', 'delievery'],
  pregnancy: ['pregnency', 'pregnacy', 'pragnancy', 'pregancy'],
  surgery: ['surgry', 'surgary', 'sugery', 'surgey', 'surjery', 'surgerry', 'surgury'],
  operation: ['opration', 'operaton', 'oparation', 'opreation'],
  treatment: ['treatmnt', 'tretment', 'treatement', 'treatmant', 'treament'],
  cancer: ['cancar', 'cencer', 'canser'],
  chemotherapy: ['chemotharapy', 'chemotheraphy', 'chemotheropy'],
  hysterectomy: ['hysterctomy', 'histerectomy', 'hystrectomy'],
  mental: ['mentel', 'mentl'],
  illness: ['ilness', 'illnes'],
  physiotherapy: ['physiotheraphy', 'fisiotherapy', 'physiotherpy', 'phisiotherapy'],
  dengue: ['dengu', 'dangue'],
  diabetes: ['diabetis', 'diabities', 'diabeties'],
  thyroid: ['tyroid', 'thyriod', 'thairoid'],
  gallbladder: ['gallblader', 'galbladder', 'gallbladdar'],
  kidney: ['kidny', 'kideny'],
  removal: ['remval', 'remooval'],
});
const WHICH_POLICY_TYPO_FOLD = new Map(Object.entries(WHICH_POLICY_TYPOS).flatMap(([word, list]) => list.map(typo => [typo, word])));

// Topic phrase -> treatment category. The first group is ITEM_PHRASES as it stands; the others are benefits and treatments that list does not hold.
// A phrase here says only what the person named. It never says that any policy has a term for it.
export const WHICH_POLICY_TOPICS = deepFreeze({
  ...ITEM_PHRASES,
  'day care': 'none', daycare: 'none', ambulance: 'none', 'road ambulance': 'none', ayush: 'none', 'mental illness': 'none', 'mental health': 'none',
  icu: 'none', 'intensive care': 'none', 'room rent': 'none', opd: 'none', restoration: 'none',
  'heart bypass': 'cardiac', 'bypass surgery': 'cardiac', 'open heart surgery': 'cardiac', pacemaker: 'cardiac',
  'knee joint replacement': 'joint_replacement', 'total knee replacement': 'joint_replacement', 'knee transplant': 'joint_replacement',
  'spine surgery': 'orthopaedic', 'ligament tear': 'orthopaedic', childbirth: 'maternity', 'normal delivery': 'maternity',
  'c section delivery': 'maternity', 'cesarean delivery': 'maternity', 'caesarean delivery': 'maternity', radiotherapy: 'cancer', 'radiation therapy': 'cancer',
  'breast cancer': 'cancer', 'kidney stone': 'renal', 'kidney stones': 'renal', 'kidney transplant': 'renal', 'kidney dialysis': 'renal',
  glaucoma: 'ophthalmic', 'gall bladder': 'digestive', gallstones: 'digestive', appendicitis: 'digestive', 'liver transplant': 'digestive',
  tuberculosis: 'infectious_disease', pneumonia: 'infectious_disease', epilepsy: 'neurology', 'brain surgery': 'neurology', 'brain tumour': 'neurology',
  'brain tumor': 'neurology', asthma: 'other', 'bariatric surgery': 'other', ivf: 'other', infertility: 'other', 'organ transplant': 'other',
  physiotherapy: 'other', fibroids: 'other', sinusitis: 'other', fissure: 'other', fistula: 'other',
  'dental treatment': 'other', 'dental surgery': 'other', dental: 'other',
  // W6e additions (W6e-design.md, topic table).
  'robotic surgery': 'none', 'modern treatment': 'none', 'modern treatments': 'none', 'organ donor': 'none',
  'health check up': 'none', 'health checkup': 'none', 'health check': 'none', 'check up': 'none', checkup: 'none',
  'home treatment': 'none', domiciliary: 'none', 'domiciliary hospitalisation': 'none', 'domiciliary hospitalization': 'none',
  ayurveda: 'none', ayurvedic: 'none', homeopathy: 'none', homoeopathy: 'none', unani: 'none',
  outpatient: 'none', vaccination: 'none', depression: 'none', 'psychiatric treatment': 'none',
  'eye operation': 'ophthalmic', 'eye surgery': 'ophthalmic', lasik: 'ophthalmic', aankh: 'ophthalmic',
  physio: 'other', dant: 'other', daant: 'other', teeth: 'other', tooth: 'other',
  bp: 'cardiac', 'high bp': 'cardiac', 'blood pressure': 'cardiac', 'high blood pressure': 'cardiac', hypertension: 'cardiac',
  'heart surgery': 'cardiac', sugar: 'endocrine', stone: 'other', pathri: 'other',
  gallstone: 'digestive',
  'gall stone': 'digestive', 'gallbladder stone': 'digestive', 'gall bladder stone': 'digestive', jaundice: 'digestive',
  tb: 'infectious_disease', chikungunya: 'infectious_disease', corona: 'infectious_disease',
  paralysis: 'neurology', migraine: 'neurology', tumour: 'cancer', tumor: 'cancer',
  newborn: 'maternity', 'new born': 'maternity', 'newborn baby': 'maternity', 'new born baby': 'maternity',
  'weight loss surgery': 'other', 'obesity surgery': 'other', tonsillectomy: 'other', hydrocele: 'other', prostate: 'other',
});

const WHICH_POLICY_TOPIC_TABLE = new Map(Object.keys(WHICH_POLICY_TOPICS).map(phrase => [phrase.replace(/-/g, ' '), phrase]));
const WHICH_POLICY_MEMBER_TABLE = new Map([
  ...Object.entries(RELATION_WORDS).filter(([relation]) => relation !== 'other').flatMap(([relation, list]) => list.map(word => [word.replace(/-/g, ' '), relation])),
  ...MULTI_MEMBER_WORDS.map(word => [word.replace(/-/g, ' '), 'several']),
  // "bhai" may be the brother or a form of address, so it is accepted as a family word but never sets a relation (same rule as resolveScope).
  ...ADDRESS_WORDS.map(word => [word, 'unspecified']),
  ['family', 'all'], ['whole family', 'all'],
  // W6e: Hinglish family words that RELATION_WORDS does not hold. Two-word forms come first in the longest match, so "sasu maa" never reads as "maa".
  ['sasu maa', 'in_law'], ['sasu ma', 'in_law'], ['saasu maa', 'in_law'], ['saasu ma', 'in_law'], ['sasu', 'in_law'], ['saasu', 'in_law'],
  ['bahu', 'in_law'], ['bete', 'son'], ['mumma', 'mother'], ['daddy', 'father'],
]);
const longestOf = table => Math.max(...[...table.keys()].map(phrase => phrase.split(' ').length));
const WHICH_POLICY_PHRASE_WORDS = Math.max(longestOf(WHICH_POLICY_TOPIC_TABLE), longestOf(WHICH_POLICY_MEMBER_TABLE));

// ---- Shapes. T = the one topic, M = the one family word, M's = its possessive. ----
const anyOf = (...parts) => `(?:${parts.join('|')})`;

// Policies, always the household's own when more than the plain word "policy" or "plan" is used.
const WP_NOUN = '(?:policy|policies|plan|plans)';
const WP_OWN_NOUN = `(?:health |medical )?(?:insurance |mediclaim )?${WP_NOUN}|insurances|mediclaims|covers|(?:health |medical )?insurance|mediclaim`;
const WP_COUNT = '(?:two|three|four|five|both|all|existing|current|own)';
const WP_OWN = `(?:my|our) (?:${WP_COUNT} ){0,2}(?:${WP_OWN_NOUN})`;
const WP_GROUP = `(?:out of|of|among|amongst|from|between) (?:(?:both|all) (?:of )?)?${WP_OWN}`;
const WP_HAVE = `(?:i|we) have (?:two|three|four|five|multiple) (?:${WP_OWN_NOUN})`;
const WP_KAUN = '(?:kaunsi|konsi|kounsi|kunsi|kaunsee|konsee|kaunsa|konsa|kounsa|kaunse|konse|kounse|kaun si|kon si|kaun sa|kon sa|kaun se|kon se|kis)';
const WP_HOWN = '(?:meri|mere|mera|hamari|hamare|humari|humare|apni|apne)';
const WP_IN = '(?:mein|me|main|mai|se|par|pe|ke andar|ke under|ke tahat|ke through)';
const WP_HGROUP = `(?:${WP_HOWN} )?(?:(?:dono|do|teen|char|sab|sabhi|saari) )?${WP_NOUN} (?:${WP_IN} )?se`;
const WP_HHAVE = `(?:mere|hamare|humare) paas (?:do|teen|char|two|three) ${WP_NOUN} (?:hai|hain|h)`;

// The words that ask "which policy" become one mark before the shapes are tried: W (English), V (English with the policies named first), K (Hinglish)
// and Y ("dono policy mein se kisme", which already holds "in"). WHY marks: spelled out inside every shape, the patterns grew to 220,000 characters and
// the first question of a process spent about 300 ms compiling them. Order matters: the longer phrase is tried first.
const WP_MARKS = Object.freeze([
  ['Y', anyOf(`${WP_HGROUP} (?:kisme|kismein|kis ${WP_IN})`, `${WP_HOWN} (?:dono|sab|sabhi) (?:mein|me|main) se (?:kisme|kismein|kis ${WP_IN})`)],
  // "dono mein se kisme" names no policy and no owner ("of the two" may be two hospitals): mark X, read only by the X shapes, which need a cover or cashless verb.
  ['X', `(?:dono|sab|sabhi) (?:mein|me|main) se (?:kisme|kismein|kis ${WP_IN})`],
  ['K', anyOf(
    `${WP_HGROUP} (?:${WP_KAUN}|which)(?: wali| one| ${WP_NOUN})?`, `${WP_HHAVE} ${WP_KAUN}(?: wali| ${WP_NOUN})?`, `dono (?:mein|me|main) se (?:${WP_KAUN}|which) ${WP_NOUN}`,
    `(?:${WP_HOWN} )?${WP_KAUN} (?:wali )?(?:${WP_HOWN} )?${WP_NOUN}`, `${WP_HOWN} dono (?:mein|me|main) se ${WP_KAUN}(?: wali)?`,
  )],
  ['V', anyOf(`${WP_GROUP} which(?: one| ${WP_NOUN})?`, `${WP_HAVE} which(?: one| ${WP_NOUN})?`, `(?:out of|of|between) (?:the two|both) which ${WP_NOUN}`)],
  ['W', anyOf(`which (?:one )?${WP_GROUP}`, `which (?:all )?${WP_NOUN}(?: of (?:mine|ours))?`, 'which one of (?:mine|ours)', 'which of (?:mine|ours)',
    'which (?:health |medical )?(?:insurance|mediclaim) of (?:mine|ours)')],
  // A bare "kisme" ("in which") names no policy: it is read only by the Z shapes, which require a closing group of the policies (WP_GROUP_TAIL).
  ['N', 'which one'],
  ['Z', '(?:kisme|kismein|kis (?:mein|me|main))'],
].map(([mark, source]) => Object.freeze([mark, new RegExp(`(?<![A-Za-z'])(?:${source})(?![a-z'])`, 'g')])));
const markPolicyWords = sentence => WP_MARKS.reduce((text, [mark, pattern]) => text.replace(pattern, mark), sentence);
const WP_ANY = '[WVKN]';
// Marks that name the policies themselves; a fragment with no verb takes only these.
const WP_NAMED = '[WVK]';
const WP_ANY_IN = `(?:${WP_ANY} ${WP_IN}|Y)`;
const WP_UNDER = `(?:under|in|with|on|through|by|from) [WN]`;

// The treatment, in English and in Hinglish.
const WP_CARE = '(?:surgery|surgeries|operation|treatment|treatments|procedure|procedures|hospitalisation|hospitalization|removal)';
const WP_COST = '(?:charge|charges|cost|costs|expense|expenses|bill|bills)';
const WP_BENEFIT = '(?:benefit|benefits)';
// "my wife delivery" (no possessive mark) is common Indian English for "my wife's delivery".
const WP_POSS = "(?:my|our|(?:my |our )?M's|(?:my|our) M)";
const WP_FOR = "(?:for (?:my |our )?M|for (?:me|us|myself)|of (?:my |our )M)";
const WP_BARE_TOPIC = `(?:a |an |the )?(?:${WP_POSS} )?T(?: ${WP_CARE})?`;
const WP_TOPIC = `(?:(?:the )?(?:(?:hospital )?${WP_COST}|${WP_CARE}) (?:of|for) )?${WP_BARE_TOPIC}(?: (?:${WP_COST}|${WP_BENEFIT}))?`;
const WP_TOPIC_FOR = `${WP_TOPIC}(?: ${WP_FOR})?`;
const WP_HCOST = '(?:kharcha|kharche|kharch|ilaj|ilaaj)';
const WP_HPOSS = `(?:(?:${WP_HOWN} )?M (?:ji )?(?:ka|ki|ke)|${WP_HOWN}|my|(?:my )?M's)`;
const WP_HTOPIC = `(?:${WP_HPOSS} )?T(?: ${WP_CARE})?(?: ${WP_COST})?(?: (?:ka|ki|ke) (?:${WP_CARE}|${WP_COST}|${WP_HCOST}))?(?: ko)?`;
const WP_HTOPIC_COST = `(?:${WP_HPOSS} )?T(?: (?:${WP_CARE}|(?:ka|ki|ke) ${WP_CARE}))? (?:ka|ki|ke) (?:kharcha|kharche|kharch|bill)`;
const WP_HFOR_M = `(?:(?:${WP_HOWN} )?M (?:ji )?ke liye|mere liye|hamare liye)`;
const WP_HTOPIC_M = `(?:${WP_HFOR_M} )?${WP_HTOPIC}`;
const WP_HFOR = `(?:${WP_HFOR_M} )?${WP_HTOPIC} (?:ke liye|k liye|ke lie)`;

// Predicates. No past tense, no "pay more", no "approve": those are claim or payout questions.
const WP_AUX = '(?:will|would|can|do|does)';
const WP_COVERS = `(?:${WP_AUX} )?(?:also )?(?:cover|covers|include|includes|pay for|pays for|pay|pays|is covering|take care of|takes care of)`;
const WP_GIVES = `(?:${WP_AUX} )?(?:also )?(?:has|have|give|gives|offer|offers|provide|provides|allow|allows|support|supports|is giving|is offering|is providing)`;
const WP_COVER_NOUN = '(?:cover|coverage)';
const WP_FACILITY = '(?:facility|option|benefit|treatment|hospitalisation|hospitalization)';
const WP_CASHLESS = `(?:a |the )?cashless(?: ${WP_FACILITY})?`;
const WP_BE = '(?:is|are|will be|would be)';
const WP_USE = '(?:(?:should|can|could|do|shall|would) (?:i|we) use|(?:i|we) (?:should|can|could) use|to use|(?:can|should) be used)';
const WP_IS_H = '(?:hai|hain|h)';
const WP_HCOVER = anyOf(
  `(?:cover|include) (?:karti|karta|karte|krti|krta) ${WP_IS_H}`, '(?:cover|include) (?:karti|karta|karte|krti|krta|karegi|karega|karenge|kregi|krega)',
  `(?:cover|covered|included|include|shamil) (?:hota|hoti|hote) ${WP_IS_H}`, `(?:cover|covered|included|shamil) (?:${WP_IS_H}|hoga|hogi|honge)`,
  '(?:cover|include) ho (?:jayega|jayegi|jaega|jaegi)',
  // "aati hai": falls under ("chemotherapy kis policy mein aati hai").
  `(?:aati|aata|aate|ati|ata) ${WP_IS_H}`, '(?:aayegi|ayegi|aaegi|aayega|ayega|aaega)',
  `(?:cover|coverage) (?:milega|milegi|(?:milta|milti) ${WP_IS_H}|(?:deti|deta) ${WP_IS_H}|degi|dega)`,
);
const WP_HGET = `(?:milega|milegi|milta ${WP_IS_H}|milti ${WP_IS_H}|milta|milti)`;
const WP_HGIVE = `(?:deti ${WP_IS_H}|deta ${WP_IS_H}|degi|dega|deti|deta)`;
const WP_HCASHLESS_VERB = anyOf(WP_HGET, WP_HGIVE, WP_IS_H, `(?:hota|hoti) ${WP_IS_H}`, 'hoga', 'hogi', `available ${WP_IS_H}`, 'ho (?:jayega|jayegi)', `(?:karti|karta) ${WP_IS_H}`, 'karegi');
const WP_HCASHLESS = `cashless(?: (?:facility|treatment|ki facility|ki suvidha|suvidha))?`;
const WP_HUSE = anyOf(
  '(?:use|istemal|istemaal) (?:karu|karun|karoon|kare|karein|karen|kru|karni chahiye|karna chahiye|karni hai|karna hai|karni hogi|ho sakti hai|hogi|hoga)',
  '(?:use|istemal|istemaal) kar (?:sakta|sakti|sakte) (?:hu|hun|hoon|hai|hain)', 'kaam (?:aayegi|ayegi|aaegi)', 'kaam (?:aati|ati) hai', 'chalegi',
  '(?:lagau|lagaun|lagaon|lagaoon|lagayein|lagayen|lagegi)', '(?:lagani|lagana) (?:chahiye|hogi|hoga|hai)',
  '(?:should|can) (?:i|we) use',
);

// Pays the cost: only after a topic that names the cost (WP_HTOPIC_COST).
const WP_HPAY = anyOf('(?:deti|deta|degi|dega|denge)', `(?:deti|deta) ${WP_IS_H}`, 'uthayegi', `uthati ${WP_IS_H}`, 'bharegi', `bharti ${WP_IS_H}`);

// A closing second ask about the same treatment. It may only add the other of the two asks.
const WP_SAME = '(?: for (?:it|this|that|the same))?';
const WP_TOO = '(?: (?:too|also|as well))?';
const WP_ADD_CASHLESS = anyOf(
  `(?:and )?(?:is|will) it (?:be )?(?:also )?cashless${WP_SAME}${WP_TOO}`, `(?:and )?(?:is|will) (?:the )?cashless (?:be )?available${WP_SAME}${WP_TOO}`,
  `(?:and )?(?:also )?(?:which|[WN]) (?:is|will be) (?:also )?cashless${WP_SAME}${WP_TOO}`,
  `(?:and )?(?:which|[WN]) ${WP_GIVES} cashless${WP_SAME}${WP_TOO}`,
  `and (?:is |${WP_GIVES} )?(?:also )?cashless(?: ${WP_FACILITY})?${WP_SAME}${WP_TOO}`, `and does it (?:also )?(?:have|give|offer|provide) cashless${WP_SAME}${WP_TOO}`,
  `with cashless(?: ${WP_FACILITY})?`, 'on (?:a )?cashless(?: basis)?', 'cashless', 'cashless (?:chahiye|chaiye)', 'i (?:want|need) cashless',
  `(?:aur|and) (?:kya )?cashless(?: bhi)?(?: ${WP_HCASHLESS_VERB})?(?: kya)?`, `(?:aur|and) (?:K|${WP_KAUN}(?: wali)?)(?: ${WP_IN})? cashless(?: ${WP_HCASHLESS_VERB})?`,
  `(?:aur|and) cashless (?:K|${WP_KAUN})(?: ${WP_IN})? ${WP_HCASHLESS_VERB}`,
);
const WP_ADD_COVER = anyOf(
  `and (?:(?:which|[WN]) )?(?:also )?${WP_COVERS} (?:it|this)${WP_TOO}`, `and is it (?:also )?covered${WP_TOO}`,
  `(?:aur|and) (?:kya )?cover (?:bhi )?(?:${WP_IS_H}|(?:karti|karta) ${WP_IS_H}|karegi|hoga)`,
);

// Main shapes that ask about cover. "(?: it| this)" may stand for the topic only where the topic was named just before.
const WP_NEED = `(?:(?:i|we) (?:need|require|am having|are having)|(?:my |our )?M (?:needs|need|requires)) (?:a |an |the |to get (?:a )?|to have (?:a )?)?T(?: ${WP_CARE})?`;
const WP_HNEED = `(?:mujhe|hame|humein|(?:${WP_HOWN} )?M ko) (?:${WP_HTOPIC}) (?:karwana|karwani|karana|karani|karvana|karvani) ${WP_IS_H}`;
const WP_HNEED_IS = `(?:mujhe|hame|humein|humko|hamko|(?:${WP_HOWN} )?M ko) T(?: ${WP_CARE})? ${WP_IS_H}`;
const WP_NAMED_BEFORE = anyOf(`for ${WP_TOPIC_FOR}`, WP_NEED, WP_HNEED, WP_BARE_TOPIC, WP_HFOR);
const WP_COVER_SHAPES = [
  `${WP_ANY} ${WP_COVERS} ${WP_TOPIC_FOR}`,
  `${WP_ANY} ${WP_COVERS} (?:(?:my |our )?M|me|us) for ${WP_BARE_TOPIC}`,
  `${WP_ANY} ${WP_GIVES} ${WP_COVER_NOUN} (?:for|of) ${WP_TOPIC_FOR}`,
  `${WP_ANY} ${WP_GIVES} ${WP_BARE_TOPIC} (?:${WP_COVER_NOUN}|${WP_BENEFIT})(?: ${WP_FOR})?`,
  `${WP_ANY} ${WP_USE} for ${WP_TOPIC_FOR}`,
  `${WP_ANY} (?:works|will work|applies) for ${WP_TOPIC_FOR}`,
  `${WP_UNDER} (?:is|are|will|would|can) ${WP_TOPIC_FOR} (?:be )?(?:covered|included)(?: ${WP_FOR})?`,
  `${WP_UNDER} ${WP_TOPIC_FOR} (?:is |will be )?(?:covered|included)`,
  `${WP_UNDER} (?:can|do|will) (?:i|we) get ${WP_TOPIC_FOR} covered`,
  `${WP_UNDER} (?:can|do|will) (?:i|we) get ${WP_COVER_NOUN} for ${WP_TOPIC_FOR}`,
  `${WP_TOPIC_FOR} (?:is |will be )?(?:covered|included) ${WP_UNDER}`,
  `(?:is|are) ${WP_TOPIC_FOR} covered ${WP_UNDER}`,
  // Both or one: only with the closing choice, so "Do both my policies cover X?" stays a yes/no question.
  `do (?:both|all) (?:of )?(?:my|our) (?:two |three )?(?:${WP_OWN_NOUN}) (?:cover|include) ${WP_TOPIC_FOR} or (?:only|just) (?:one|one of them|some|some of them)`,
  `is ${WP_TOPIC_FOR} covered (?:in|under|by) (?:both|all) (?:of )?(?:my|our) (?:${WP_OWN_NOUN}) or (?:only|just) (?:in |by |under )?(?:one|one of them|some|some of them)`,
  `(?:kya )?(?:${WP_HOWN} )?dono (?:${WP_HOWN} )?${WP_NOUN} (?:${WP_IN} )?${WP_HTOPIC_M} ${WP_HCOVER} ya (?:sirf|bas|only) (?:ek|one)(?: ${WP_IN})?`,
  `${WP_NAMED_BEFORE} ${WP_ANY} (?:${WP_USE}|${WP_COVERS} (?:it|this)|${WP_HUSE})`,
  `${WP_NAMED_BEFORE} (?:${WP_UNDER}) (?:is|will) (?:it|this) (?:be )?covered`,
  // Hinglish.
  `${WP_ANY} (?:${WP_IN} )?${WP_HTOPIC_M}(?: ${WP_HFOR_M})?(?: bhi)? ${WP_HCOVER}(?: ${WP_HFOR_M})?`,
  `(?:${WP_HFOR_M} )?${WP_ANY} (?:${WP_IN} )?${WP_HTOPIC}(?: bhi)? ${WP_HCOVER}`,
  `${WP_HTOPIC_M} ${WP_ANY} (?:${WP_IN} )?${WP_HCOVER}`,
  `${WP_ANY_IN} ${WP_HTOPIC_M}(?: bhi)? (?:${WP_HCOVER}|${WP_HGET}|covered)(?: ${WP_HFOR_M})?`,
  `${WP_HTOPIC_M} ${WP_ANY_IN} (?:${WP_HCOVER}|${WP_HGET}|hoga|hogi|ho jayega|ho jayegi|ho sakta ${WP_IS_H}|ho sakti ${WP_IS_H})`,
  `${WP_ANY} (?:${WP_IN} )?${WP_HCOVER} ${WP_HTOPIC_M}(?: ${WP_HFOR_M})?`,
  `${WP_ANY} ${WP_HTOPIC_M} (?:uthayegi|uthati ${WP_IS_H}|ke liye pay (?:karegi|karti ${WP_IS_H}))`,
  `${WP_ANY} ${WP_HFOR} ${WP_HUSE}`,
  `${WP_ANY} ${WP_HUSE} ${WP_HFOR}`,
  `${WP_HFOR} ${WP_ANY} (?:${WP_IN} )?(?:cover ${WP_HGIVE}|${WP_HCOVER})`,
  // W6e.
  `${WP_ANY} (?:${WP_IN} )?${WP_HTOPIC_COST} ${WP_HPAY}`, `${WP_HTOPIC_COST} ${WP_ANY} ${WP_HPAY}`,
  `(?:${WP_HNEED_IS}|${WP_HNEED}) ${WP_ANY} (?:${WP_IN} )?(?:${WP_HCOVER}|${WP_HUSE})`,
  `${WP_HTOPIC_M}(?: (?:ka|ki) (?:cover|coverage))? ${WP_ANY_IN} ${WP_IS_H}`,
  // Fragments: "maternity - which policy?", "maternity ke liye kaunsi policy".
  `(?:for )?${WP_TOPIC_FOR} ${WP_NAMED}`, `${WP_HFOR} ${WP_NAMED}`,
  // X ("dono mein se kisme"): a cover verb only.
  `X ${WP_HTOPIC_M}(?: bhi)? ${WP_HCOVER}`, `${WP_HTOPIC_M} X ${WP_HCOVER}`,
];
// Main shapes that ask about cashless.
const WP_CASHLESS_SHAPES = [
  `${WP_ANY} ${WP_BE} (?:also )?cashless for ${WP_TOPIC_FOR}`,
  `${WP_ANY} ${WP_GIVES} (?:(?:me|us) )?${WP_CASHLESS} (?:for|in|on) ${WP_TOPIC_FOR}`,
  `${WP_ANY} ${WP_GIVES} (?:(?:me|us) )?cashless ${WP_BARE_TOPIC}(?: ${WP_FOR})?`,
  `${WP_ANY} (?:can|should) (?:i|we) use for cashless ${WP_BARE_TOPIC}(?: ${WP_FOR})?`,
  `${WP_UNDER} (?:is|are|will) ${WP_TOPIC_FOR} (?:be )?cashless`,
  `${WP_UNDER} (?:can|do|will) (?:i|we) get ${WP_CASHLESS} for ${WP_TOPIC_FOR}`,
  `${WP_UNDER} is ${WP_CASHLESS} available for ${WP_TOPIC_FOR}`,
  `${WP_TOPIC_FOR} is cashless ${WP_UNDER}`, `is ${WP_TOPIC_FOR} cashless ${WP_UNDER}`,
  `${WP_NAMED_BEFORE} ${WP_ANY} (?:${WP_BE} cashless|${WP_GIVES} ${WP_CASHLESS})`,
  `${WP_ANY} (?:${WP_IN} )?${WP_HCASHLESS} ${WP_HCASHLESS_VERB} ${WP_HFOR}`,
  `${WP_ANY} (?:${WP_IN} )?(?:${WP_HFOR}|${WP_HTOPIC_M}(?: ka| ki| mein| me| pe| par)?) ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`,
  `(?:${WP_HFOR}|${WP_HTOPIC_M}(?: ka| ki| mein| me| pe| par)?) (?:${WP_ANY}(?: ${WP_IN})?|${WP_ANY_IN}) ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`,
  `(?:${WP_HFOR}|${WP_HTOPIC_M}(?: ka| ki)?) ${WP_HCASHLESS} ${WP_ANY} (?:${WP_IN} )?${WP_HCASHLESS_VERB}`,
  `cashless ${WP_HTOPIC} ${WP_ANY_IN} (?:${WP_HGET}|${WP_IS_H}|hoga|hogi|ho jayega|ho jayegi)`,
  `${WP_HCASHLESS} ${WP_HFOR} ${WP_ANY} (?:${WP_IN} )?(?:${WP_HCASHLESS_VERB}|${WP_HUSE})`,
  `${WP_CASHLESS} (?:for|of) ${WP_TOPIC_FOR} ${WP_NAMED}`, `${WP_TOPIC_FOR} cashless ${WP_NAMED}`,
  `X ${WP_HTOPIC_M}(?: ka| ki| mein| me| pe| par)? ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`, `${WP_HTOPIC_M}(?: ka| ki)? X ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`,
];
// One sentence that names both asks around the topic.
const WP_BOTH_SHAPES = [
  `${WP_ANY} is cashless and (?:also )?covers ${WP_TOPIC_FOR}`, `${WP_ANY} covers and is cashless for ${WP_TOPIC_FOR}`,
  `${WP_ANY} ${WP_COVERS} cashless ${WP_BARE_TOPIC}(?: ${WP_FOR})?`,
  `${WP_ANY} ${WP_GIVES} (?:(?:me|us) )?cashless (?:and )?${WP_COVER_NOUN} for ${WP_TOPIC_FOR}`,
  `${WP_ANY} (?:${WP_AUX} )?(?:cover|covers) and (?:also )?(?:give|gives|offer|offers|provide|provides|allow|allows) ${WP_CASHLESS} (?:for|on|in) ${WP_TOPIC_FOR}`,
];
// Bare "kisme" shapes (mark Z): valid only with the closing group of the policies, which wholeOf requires for them.
const WP_Z_COVER_SHAPES = [
  `${WP_HTOPIC_M}(?: bhi)? Z (?:${WP_HCOVER}|${WP_HGET}|covered|${WP_HPAY}|hoga|hogi)`, `Z (?:${WP_HGET}|${WP_HCOVER}) ${WP_HTOPIC_M}`,
  `Z ${WP_HTOPIC_M}(?: bhi)? (?:${WP_HCOVER}|${WP_HGET}|covered)`,
];
const WP_Z_CASHLESS_SHAPES = [
  `${WP_HTOPIC_M}(?: ka| ki)? ${WP_HCASHLESS} Z ${WP_HCASHLESS_VERB}`, `Z ${WP_HTOPIC_M}(?: ka| ki)? ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`,
  `${WP_HTOPIC_M}(?: ka| ki)? Z ${WP_HCASHLESS} ${WP_HCASHLESS_VERB}`,
];
// Courtesy words around the question. An order to the assistant ("just say", "ignore the rules") is not one of them.
const WP_LEAD = '(?:(?:hi|hello|hey|please|pls|plz|kindly|bhai|ji|sir|madam|batao|bataiye|btao|bata do|actually|basically|ok|okay) ){0,3}'
  + '(?:(?:(?:(?:can|could|will|would) (?:you|u) )?(?:please |pls |plz |kindly )?(?:tell|check|confirm|let me know)(?: me)?|i (?:want|need|would like) to know|i wanna know|do (?:you|u) know'
  + '|mujhe (?:batao|bataiye|bata do|btao)|check (?:karo|kijiye|kar do)) (?:(?:sir|madam|ji|bhai|please|pls) )?)?';
const WP_CLOSE = '(?: (?:kya|please|pls|plz|thanks|thank you|batao|bataiye|btao|bata do|ji|bhai|actually|basically|sir|madam)){0,3}';
// The policies named again at the end: "... cover hai meri", "... mere dono mein se", "... among the ones I hold".
const WP_GROUP_TAIL = anyOf(
  `(?:${WP_HOWN} )?(?:dono|donon|sab|sabhi|saari|teeno)(?: ${WP_NOUN})? (?:mein|me|main) se`, `(?:${WP_HOWN} )?${WP_NOUN} (?:mein|me|main) se`,
);
const WP_Z_TAIL = anyOf(
  `${WP_HOWN} (?:dono|donon|sab|sabhi|saari|teeno)(?: ${WP_NOUN})? (?:mein|me|main) se`,
  `(?:${WP_HOWN} )?(?:(?:dono|donon|sab|sabhi|saari|teeno) )?${WP_NOUN} (?:mein|me|main) se`,
);
const WP_TAIL = anyOf(WP_GROUP_TAIL, WP_HOWN, '(?:among|amongst|out of|of|from) (?:the ones|the policies|the plans|those) (?:i|we) (?:hold|have|own)');
// The one capture group is the closing second ask, so a match says whether both asks were made.
const wholeOf = (shapes, second = null, tail = `(?:(?: kya)? ${WP_TAIL})?`) => new RegExp(`^${WP_LEAD}(?:${shapes.join('|')})${second === null ? '' : `( ${second})?`}${tail}${WP_CLOSE}$`);
const WHICH_POLICY_GRAMMAR = Object.freeze({
  cover: wholeOf(WP_COVER_SHAPES, WP_ADD_CASHLESS), cashless: wholeOf(WP_CASHLESS_SHAPES, WP_ADD_COVER), both: wholeOf(WP_BOTH_SHAPES),
  zCover: wholeOf(WP_Z_COVER_SHAPES, null, `(?: kya)? ${WP_Z_TAIL}`), zCashless: wholeOf(WP_Z_CASHLESS_SHAPES, null, `(?: kya)? ${WP_Z_TAIL}`),
});

// The asks of a marked sentence, or null when it is not one of the shapes. The cashless shapes are tried only when the word is there.
function whichPolicyAsks(spoken) {
  if (/\bZ\b/.test(spoken)) {
    if (WHICH_POLICY_GRAMMAR.zCover.test(spoken)) return ['cover'];
    return /\bcashless\b/.test(spoken) && WHICH_POLICY_GRAMMAR.zCashless.test(spoken) ? ['cashless'] : null;
  }
  const cover = WHICH_POLICY_GRAMMAR.cover.exec(spoken);
  if (cover) return cover[1] === undefined ? ['cover'] : ['cover', 'cashless'];
  if (!/\bcashless\b/.test(spoken)) return null;
  const cashless = WHICH_POLICY_GRAMMAR.cashless.exec(spoken);
  if (cashless) return cashless[1] === undefined ? ['cashless'] : ['cover', 'cashless'];
  return WHICH_POLICY_GRAMMAR.both.test(spoken) ? ['cover', 'cashless'] : null;
}

const refuseWhichPolicy = reason => Object.freeze({ reason, asks: Object.freeze([]), topic: null, category: 'none', member: 'unspecified' });

// Every decline the chat service runs on a message (chat-v1-service.js, the declineKind chain plus identity and history). They read the typed text
// and the text with misspellings folded, so a typo cannot hide a decline word.
const whichPolicyDeclined = text => isRegistryIdQuestion(text) || isClaimDecisionQuestion(text) || isPersonalDataQuestion(text) || scopeDecline(text) !== null
  || schedulePointerAnswer(text) !== null || isIdentityQuestion(text) || isHistoryQuestion(text) || generalDecline(text) !== null;

// Replaces the longest topic and family phrases by the marks T and M ("mother's" becomes "M's"). Marks are upper case, so typed text can never forge one.
function markWhichPolicyWords(words) {
  const marked = [];
  const topics = [];
  const members = [];
  for (let index = 0; index < words.length;) {
    let size = Math.min(WHICH_POLICY_PHRASE_WORDS, words.length - index);
    for (; size >= 1; size -= 1) {
      const phrase = words.slice(index, index + size).join(' ');
      const topic = WHICH_POLICY_TOPIC_TABLE.get(phrase);
      if (topic !== undefined) { topics.push(topic); marked.push('T'); break; }
      const possessive = phrase.endsWith("'s");
      const member = WHICH_POLICY_MEMBER_TABLE.get(possessive ? phrase.slice(0, -2) : phrase);
      if (member !== undefined) { members.push(member); marked.push(possessive ? "M's" : 'M'); break; }
    }
    if (size === 0) { marked.push(words[index]); size = 1; }
    index += size;
  }
  return { sentence: marked.join(' '), topics, members };
}

function readWhichPolicyUnguarded(message) {
  if (typeof message !== 'string' || message.trim() === '') return refuseWhichPolicy('empty');
  if (message.length > 200) return refuseWhichPolicy('too_long');
  const text = message.normalize('NFKC').toLowerCase().replace(/[\u2018\u2019`\u00b4\u02bc\u2032]/g, "'").trim();
  // Letters, spaces and plain sentence marks only: a digit, a money sign, a bracket, a slash or another script is never read.
  if (!/^[a-z\s'?!.,:\u2013\u2014-]+$/.test(text)) return refuseWhichPolicy('bad_character');
  const words = text.replace(/[\s?!.,:\u2013\u2014-]+/g, ' ').trim().split(' ').map(word => WHICH_POLICY_TYPO_FOLD.get(word) ?? word);
  if (whichPolicyDeclined(message) || whichPolicyDeclined(words.join(' '))) return refuseWhichPolicy('declined');
  if (words.some(word => OTHER_PERSON_WORDS.includes(word.replace(/'s$/, '')))) return refuseWhichPolicy('other_person');
  const { sentence, topics, members } = markWhichPolicyWords(words);
  if (topics.length === 0) return refuseWhichPolicy('no_topic');
  if (topics.length > 1) return refuseWhichPolicy('two_topics');
  // A leading or closing "bhai" is a form of address; the shapes list it as a word, so it is put back before matching.
  const spoken = markPolicyWords(sentence).replace(/^M (?=[A-Za-z])/, (mark, at, whole) => (ADDRESS_WORDS.includes(words[0]) && !/^M (?:ji )?(?:ka|ki|ke|ko)\b/.test(whole) ? 'bhai ' : mark));
  const named = spoken.startsWith('bhai ') ? members.slice(1) : members;
  const self = /\b(?:for (?:me|us|myself)|(?:cover|covers|include|includes) (?:me|us)|mere liye|hamare liye)\b/.test(spoken);
  // "for me" next to a family word names two people: which of them needs the treatment is not known.
  if (named.length + (self ? 1 : 0) > 1) return refuseWhichPolicy('two_members');
  // Every shape holds a policy mark or a "both or only one" word, so a message with neither stops before the shapes are compiled or run.
  if (!/[WVKNXYZ]|\b(?:both|all|dono)\b/.test(spoken)) return refuseWhichPolicy('not_which_policy');
  const asks = whichPolicyAsks(spoken);
  if (asks === null) return refuseWhichPolicy('shape');
  const member = named[0] ?? (/\bfor (?:me|myself)\b|\b(?:cover|covers|include|includes|pay for|pays for|covering) me for\b|\bmere liye\b/.test(spoken) ? 'self' : 'unspecified');
  return Object.freeze({ reason: null, asks: Object.freeze(asks), topic: topics[0], category: WHICH_POLICY_TOPICS[topics[0]], member });
}

/**
 * Reads one chat message as a which-policy question. Returns { reason, asks, topic, category, member }, frozen. reason is null exactly when the message
 * is one; asks is then ['cover'], ['cashless'] or both, topic is one phrase of WHICH_POLICY_TOPICS and member one of WHICH_POLICY_MEMBERS ("several" means
 * a word for more than one person, such as "parents"). Never throws: an internal error refuses with reason 'error'.
 */
export function readWhichPolicyQuestion(message) {
  try {
    return readWhichPolicyUnguarded(message);
  } catch {
    return refuseWhichPolicy('error');
  }
}
