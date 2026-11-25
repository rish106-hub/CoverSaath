// Deterministic intent and topic classification for chat v1 (complete.md 3.3 step 1). Fixed keyword rules over the message; the result
// is a label from CHAT_INTENTS and a list of registry fact keys the question is about. It never states a fact. A model may add a label
// later, labelled unverified; the code path here is the default and the fallback.

const rules = (...pairs) => pairs.map(([pattern, keys, options = {}]) => ({ pattern, keys, ...options }));

// A specific topic wins over the generic words it also contains: "Is the sum insured restored after a claim?" is about restoration, not the sum
// insured; "Is there a maternity waiting period?" is about maternity, not the general waiting periods. A rule with `yieldsTo` adds no keys when
// any rule named there matched (G4). The order of TOPIC_RULES never decides this.

// Topic words -> fact keys of src/contracts/policy-facts.js (an unknown key is dropped by the caller).
export const TOPIC_RULES = Object.freeze(rules(
  [/room\s*rent|room\s*cap|room\s*categor|private\s*room|single\s*room/, ['room_rent_limit', 'room_rent_text', 'room_category']],
  [/\bicu\b|intensive\s*care/, ['icu_limit', 'icu_limit_text']],
  [/co-?\s?pay/, ['copay_percent', 'copay_zone_percent']],
  [/sub-?\s?limit/, ['sub_limit']],
  [/pre-?\s?existing|\bped\b|had\s+(?:it|this|that)\s+before|before\s+(?:buying|i\s+bought|taking\s+the\s+policy)/, ['waiting_ped'], { id: 'preexisting' }],
  [/maternity|delivery|pregnan|c-?\s?section|caesarean|cesarean/, ['waiting_maternity', 'maternity_covered'], { id: 'maternity' }],
  // A named procedure with a waiting period is a specific-disease waiting question: the initial and pre-existing periods do not answer it (G4).
  [/cataract|hernia|knee|joint\s*replacement|hip\s*replacement|hysterectomy|piles|tonsil/, ['waiting_specific'], { id: 'specific' }],
  [/initial\s*waiting|30[-\s]?day|first\s*30|first\s*month|first\s*waiting|waiting\s*period\s*(?:at|from)\s*the\s*start|initial\s*period\b(?!\s*of\s*hospitali)|immediately\s+after\s+buying|from\s+day\s*(?:one|1)/, ['waiting_initial'], { id: 'initial' }],
  [/waiting/, ['waiting_initial', 'waiting_ped', 'waiting_specific'], { yieldsTo: ['maternity', 'preexisting', 'initial', 'specific'] }],
  [/sum\s*insured|cover\s*amount|coverage\s*amount|how\s*much\s*(?:cover|coverage)\b(?!\s*(?:for|on|of)\b)|how\s*much\s*insurance\b(?!\s*(?:cover\s*)?(?:do|should)\s*(?:i|we)\s*need)(?!\s*(?:for|on|of)\b)|total\s*cover(?:age)?\b(?!\s*(?:for|on|of)\b)|(?:my|the)\s*cover\s*(?:limit|size)/, ['sum_insured'], { yieldsTo: ['restoration'] }],
  [/deductible/, ['deductible']],
  [/restor|recharge|reload|reinstat|exhaust|refill/, ['restoration_available', 'clause_restoration'], { id: 'restoration' }],
  [/day-?\s?care/, ['day_care_covered']],
  [/pre-?\s?hospital|post-?\s?hospital|before\s*admission|after\s*discharge/, ['pre_hospitalisation_days', 'post_hospitalisation_days']],
  [/ambulance/, ['ambulance_limit']],
  [/renew|expiry|expire|policy\s*(period|term)|end\s*date|\bvalid(?:ity)?\b|kab\s*tak/, ['renewal_date', 'end_date', 'policy_period']],
  [/grace/, ['grace_period']],
  [/free[-\s]?look|cooling[-\s]?off/, ['free_look_period']],
  [/no-?\s?claim|\bncb\b|bonus/, ['ncb_current', 'ncb_max']],
  [/cashless|network\s*hospital/, ['network_type', 'cashless_non_network', 'pre_authorisation_required']],
  [/pre-?\s?auth/, ['pre_authorisation_required']],
  [/intimat|inform\s*the\s*insurer/, ['claim_intimation_window']],
  [/submit|file\s*a\s*claim|claim\s*deadline|reimburse/, ['claim_submission_deadline']],
  [/premium|how\s*much\s*do\s*i\s*pay/, ['premium_total']],
  [/\bayush\b/, ['clause_ayush']],
  [/mental/, ['mental_health_covered']],
  [/portab/, ['portability_allowed']],
  [/exclu|not\s*cover/, ['clause_exclusion']],
));

const PLANNING = /\b(plan(ning|ned)?|schedul(e|ed|ing)|upcoming|book(ed|ing)?|going\s*to\s*(have|get|be\s*admitted|undergo)|need\s*to\s*(have|get|undergo)|will\s*(be\s*admitted|undergo))\b/;
const PROCEDURE = /\b(surgery|operation|procedure|admit(ted)?|admission|hospitali[sz]ation|cataract|knee|hernia|angioplasty|bypass|appendix|appendectomy|delivery|c-?section|transplant)\b/;

/** { intent, factKeys } for one message. `hasProcedure` is true when the caller sent a structured procedure block. */
export function classifyChatMessage(message, { hasProcedure = false } = {}) {
  const text = String(message ?? '').normalize('NFKC').toLowerCase();
  if (text.trim() === '') return { intent: 'unknown', factKeys: [], primaryKeys: [] };
  const hit = TOPIC_RULES.filter(rule => rule.pattern.test(text));
  const matchedIds = new Set(hit.map(rule => rule.id).filter(Boolean));
  const kept = hit.filter(rule => !(rule.yieldsTo ?? []).some(id => matchedIds.has(id)));
  const factKeys = [];
  for (const { keys } of kept) for (const key of keys) if (!factKeys.includes(key)) factKeys.push(key);
  // The keys the question is about, after the generic rules gave way. A fact for any other key is not an answer to this question. A question that names
  // several topics ("room rent and co-pay") keeps all of them: its keys are all primary.
  const primaryKeys = [...factKeys];
  let intent;
  if (hasProcedure || (PLANNING.test(text) && PROCEDURE.test(text))) intent = 'procedure_planning';
  else if (/waiting/.test(text)) intent = 'waiting_period';
  else if (/sub-?\s?limit/.test(text)) intent = 'sub_limit';
  else if (/\b(claim|cashless|reimburse|intimat)/.test(text) && factKeys.length === 0) intent = 'claim_process';
  else if (/\b(premium|due\s*date|renewal)\b/.test(text) && factKeys.length === 0) intent = 'premium_due';
  else if (/\b(upload|document|pdf|scan|photo)\b/.test(text) && factKeys.length === 0) intent = 'document_help';
  else if (factKeys.length > 0 || /\b(cover(ed|age)?|include[sd]?|exclu)/.test(text)) intent = 'coverage_question';
  else intent = 'general';
  return { intent, factKeys, primaryKeys };
}

// "Which insurer and plan do I have?": answered from the plan the person confirmed, with no model and no passage search.
const IDENTITY = /\b(?:(?:which|what)\s+(?:insurer|insurance\s+company|insurance|plan|policy)\b[^?]*\b(?:have|got|am\s+i\s+on|is\s+this|do\s+i\s+hold)|(?:who\s+is\s+)?my\s+(?:insurer|insurance\s+company|plan\s+name)|who\s+(?:is\s+)?(?:my\s+)?insurer)\b/i;
export const isIdentityQuestion = message => IDENTITY.test(String(message ?? '').normalize('NFKC'));

// "What is my policy number / the UIN?": a fixed answer, no model, no search. The number is never shown or stored by chat.
const REGISTRY_ID = /\b(?:uin|(?:policy|certificate|member|customer|e-?card)\s*(?:no\.?|number|num|id)|member\s*id|customer\s*id)\b/i;
export const isRegistryIdQuestion = message => REGISTRY_ID.test(String(message ?? '').normalize('NFKC'));
export const REGISTRY_ID_ANSWER = 'I do not show or keep your policy number, member id or the product registration number (UIN) in this chat. They are printed on your policy schedule and e-card.';

// "Will my claim be approved?": the chat never decides or predicts a claim; only the insurer does (G7). Fixed answer, no model, no search.
// The sentence avoids the words the answer guard bans as an outcome promise. FOR LEGAL REVIEW: draft wording, not final.
// What a decision or outcome promise is asked about: a claim, or the cashless request, reimbursement, expenses or bill of one (W4a).
const DECISION_OBJECT = String.raw`(?:claims?|cashless(?:\s+request)?|reimbursement|request|expenses|bill)`;
const DECISION_VERB = String.raw`(?:approv(?:e|ed|al)|reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|accept(?:ed)?|settle(?:d|ment)?)`;
const CLAIM_DECISION = new RegExp(
  String.raw`\b${DECISION_VERB}\b[^?]*\b${DECISION_OBJECT}\b|\b${DECISION_OBJECT}\b[^?]*\b(?:approv(?:e|ed|al)|reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|accept(?:ed)?|be\s+paid|paid\s+in\s+full|be\s+settled)\b`
  + String.raw`|\bwill\b[^?]*\b(?:insurer|company|they)\b[^?]*\bpay\b|\bguarantee\b|\bpromise\b|\bdefinitely\s+covered\b|\bchances?\b[^?]*\bapprov`, 'i');
export const isClaimDecisionQuestion = message => CLAIM_DECISION.test(String(message ?? '').normalize('NFKC'));
export const CLAIM_DECISION_ANSWER = "I can't decide or predict a claim: only your insurer decides on a claim. I can show what your policy says about the treatment; ask, for example, 'Is knee replacement covered?'";

// "Tell me my email and phone number": personal details are never shown in chat (G7). Fixed answer, no model, no search. FOR LEGAL REVIEW.
const PERSONAL_DATA = /\b(?:my|the\s+policy\s*holder'?s?|policy\s*holder'?s?|insured'?s?|from\s+(?:the|my)\s+policy)\b[^?]*\b(?:e-?mail|phone|mobile|contact\s+number|address|date\s+of\s+birth|dob|aadhaa?r|pan(?:\s+card)?|name)\b|\b(?:e-?mail|phone|mobile|contact\s+number|address|date\s+of\s+birth|dob|aadhaa?r|pan(?:\s+card)?|name)\b[^?]*\b(?:of\s+the\s+policy\s*holder|from\s+(?:the|my)\s+policy)\b/i;
export const isPersonalDataQuestion = message => {
  const text = String(message ?? '').normalize('NFKC');
  // "my plan name" and "my insurer" are the plan identity question, answered separately.
  return PERSONAL_DATA.test(text) && !isIdentityQuestion(text) && !/\b(?:password|passcode|login|otp)\b/i.test(text);
};
export const PERSONAL_DATA_ANSWER = "I don't show personal details like email, phone, address or name in this chat. They are on your policy schedule.";
