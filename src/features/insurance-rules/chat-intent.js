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
  [/waiting/, ['waiting_initial', 'waiting_ped', 'waiting_specific'], { id: 'waiting', yieldsTo: ['maternity', 'preexisting', 'initial', 'specific'] }],
  [/sum\s*insured|cover\s*amount|coverage\s*amount|how\s*much\s*(?:cover|coverage)\b(?!\s*(?:for|on|of)\b)|how\s*much\s*insurance\b(?!\s*(?:cover\s*)?(?:do|should)\s*(?:i|we)\s*need)(?!\s*(?:for|on|of)\b)|total\s*cover(?:age)?\b(?!\s*(?:for|on|of)\b)|(?:my|the)\s*cover\s*(?:limit|size)/, ['sum_insured'], { yieldsTo: ['restoration'] }],
  [/deductible/, ['deductible']],
  [/restor|recharge|reload|reinstat|exhaust|refill/, ['restoration_available', 'clause_restoration'], { id: 'restoration' }],
  [/day-?\s?care/, ['day_care_covered']],
  [/pre-?\s?hospital|post-?\s?hospital|before\s*admission|after\s*discharge/, ['pre_hospitalisation_days', 'post_hospitalisation_days']],
  [/ambulance/, ['ambulance_limit']],
  [/renew|expiry|expire|policy\s*(period|term)|end\s*date|\bvalid(?:ity)?\b|kab\s*tak|till\s+when|until\s+when|covered\s+(?:till|until)|policy\s*year\s*(?:start|begin)|start\s*date|commenc/, ['renewal_date', 'end_date', 'policy_period', 'start_date'], { yieldsTo: ['maternity', 'preexisting', 'initial', 'specific', 'waiting'] }],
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
// I740: a claim-process ask (cashless, reimbursement, pre-authorisation, telling the insurer, filing a claim) that also names a planned
// procedure is a claim-process question: the claim facts lead and any wait the question names follows. WHY a closed cue and only with no
// structured procedure block: the planner keeps every other planning question and every turn that sent a procedure block.
const CLAIM_PROCESS_ASK = /\b(?:cashless|reimburs\w*|pre-?auth\w*|intimat\w*)\b|\b(?:make|file|raise|submit|lodge|start)\s+(?:a\s+|the\s+|my\s+)?(?:cashless\s+|reimbursement\s+)?claim\b|\bclaim\s+(?:process|procedure|kaise)\b|\bhow\s+(?:do|can|should)\s+(?:i|we)\s+claim\b/;
export const CLAIM_PROCESS_KEYS = ['network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline'];
// The claim keys the question itself names come first (so a not-found line names the asked topic), then the other claim keys, then the rest.
const claimKeysFirst = keys => { const asked = CLAIM_PROCESS_KEYS.filter(key => keys.includes(key)); return [...asked, ...CLAIM_PROCESS_KEYS.filter(key => !asked.includes(key)), ...keys.filter(key => !CLAIM_PROCESS_KEYS.includes(key))]; };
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
  if (!hasProcedure && PLANNING.test(text) && PROCEDURE.test(text) && CLAIM_PROCESS_ASK.test(text)) return { intent: 'claim_process', factKeys: claimKeysFirst(factKeys), primaryKeys: claimKeysFirst(primaryKeys) };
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
  // Hinglish: "claim pass hua", "claim milega", "claim approve hoga". "kaise", "kab" and "kitna" make it a process, timing or amount question, not a decision.
  + String.raw`|\bclaims?\b(?![^?]*\b(?:kaise|kab|kitn[aie]|kahan)\b)[^?]{0,40}\b(?:(?:pass|approve|reject)\s+(?:hua|hoga|hogi|ho\s+gaya)|milega|milegi)\b`
  + String.raw`|\bwill\b[^?]*\b(?:insurer|company|they)\b[^?]*\bpay\b|\bguarantee\b|\bpromise\b|\bdefinitely\s+covered\b|\bchances?\b[^?]*\bapprov`, 'i');
export const isClaimDecisionQuestion = message => CLAIM_DECISION.test(String(message ?? '').normalize('NFKC'));
export const CLAIM_DECISION_ANSWER = "I can't decide or predict a claim: only your insurer decides on a claim. I can show what your policy says about the treatment; ask, for example, 'Is knee replacement covered?'";
// S2: a claim-shaped question that names a treatment or condition ("papa ka diabetic foot ulcer, claim milega?") is a case question. The chat answers it with what
// the policy says about the treatment plus the fixed claim line, never with a verdict. A pure outcome ask ("Claim milega?") names no treatment and keeps the decline.
// WHY whole words: "bp" or "room" must not fire inside another word, and typo folding is deliberately not applied here.
const CONDITION_WORDS = /\b(?:diabetes|diabetic|ulcer|dengue|malaria|typhoid|fracture|accident|cancer|chemo(?:therapy)?|dialysis|stroke|heart\s+attack|asthma|pregnan(?:t|cy)|maternity|cataract|knee|hernia|kidney\s+stone|covid|blood\s+pressure|hypertension|bp|thyroid|heart|liver|surgery|hospitali[sz](?:e|ed|ation)|admit(?:ted)?|room)\b/i;
export const namesTreatment = message => {
  const text = String(message ?? '').normalize('NFKC');
  return classifyChatMessage(text).factKeys.length > 0 || PROCEDURE.test(text.toLowerCase()) || CONDITION_WORDS.test(text);
};
// The treatment and condition words a question names, lowercased: the relevance floor in the chat service checks the cited evidence against them.
export const treatmentWordsIn = message => {
  const text = String(message ?? '').normalize('NFKC');
  const found = new RegExp(`${CONDITION_WORDS.source}|${PROCEDURE.source}`, 'gi');
  return [...new Set((text.match(found) ?? []).map(word => word.toLowerCase()))];
};
// WHY guarantee, promise and definitely are excluded: they ask for a certainty the chat can never give, treatment named or not ("Guarantee my surgery claim will be settled").
const CERTAINTY_ASK = /\b(?:guarantee|promise|definitely)\b/i;
// CD1: an outcome ask about the person's own claim ("My cashless claim was rejected") that names no treatment keeps the claim-decision decline.
// WHY: cashless, reimbursement and pre-authorisation raise only the claim-process keys, which namesTreatment counts, so the S2 lift took these asks.
// WHY an anchored whole-question shape and not a list of process words: a process ask after the outcome ("My cashless claim was rejected, what is
// the claim intimation window?") must keep today's answer, and a deny-list of question words missed those. Only the outcome statement itself, with
// at most one closed tail ("why", "what now", "what can I do"), is withheld from the lift; any other message keeps today's behaviour.
// Round 4: past statements keep the extras (family words, a place, "by ..."); a present or future ask uses a tight shape, so "Will my reimbursement be paid by cheque?" and "Is my network hospital cashless approved?" keep today's answer.
// Round 5: the words before the object come from a closed family and possessive list, so "My cashless card request was approved" and "My nearest hospital's cashless was approved" keep today's answer.
// Round 6: "by ..." names only the insurer side (insurer, company, TPA, hospital, them, or an insurer name), so "approved by IRDAI" or "by the government" keeps today's answer.
const OUTCOME_OWN = String.raw`(?:my|our|mera|meri|mere|hamara|hamari|hamare)`;
const OUTCOME_WORD = String.raw`[a-z'-]+`;
const OUTCOME_FILL = String.raw`(?:(?:father|mother|mom|mum|dad|papa|mummy|maa|wife|husband|son|daughter|brother|sister|parents?|family|grandfather|grandmother|grandpa|grandma|in|law|in-law|ji|ka|ki|ke|last|recent|latest|own|health|insurance|policy)(?:'s|s')?\s+){0,3}?`;
const OUTCOME_OBJECT = String.raw`${DECISION_OBJECT}(?:\s+(?:claim|request))?`;
const OUTCOME_PLACE = String.raw`(?:\s+(?:at|in|from)\s+${OUTCOME_WORD}(?:\s+${OUTCOME_WORD})?)?`;
const OUTCOME_VERB = String.raw`(?:approv(?:e|ed|al)|reject(?:ed|ion)?|declin(?:e|ed)|den(?:y|ied)|settled?|paid|pass)`;
const OUTCOME_AUX = String.raw`(?:(?:was|is|got|gets|get|has\s+been|have\s+been|been|will\s+be|would\s+be|be|not|unfortunately|again|already|just|finally|also|completely|partially|fully)\s+){0,3}`;
const OUTCOME_PAST_AUX = String.raw`(?:was|got|has\s+been|have\s+been|had\s+been)\s+`;
const OUTCOME_HINGLISH_PAST = String.raw`(?:nahi\s+|nahin\s+)?(?:ho\s+gaya|ho\s+gayi|ho\s+gya|hua|hui|kar\s+di(?:ya)?(?:\s+gaya)?|kiya)(?:\s+(?:kya|hai))?`;
const OUTCOME_HINGLISH_FUTURE = String.raw`(?:nahi\s+|nahin\s+)?(?:hoga|hogi)(?:\s+kya)?`;
const OUTCOME_END = String.raw`(?:\s+(?:by\s+(?:the\s+)?(?:insurer|insurance\s+company|company|tpa|hospital|them|${OUTCOME_WORD}\s+(?:health|insurance|ergo|general|allianz))|for\s+(?:pre-?auth(?:ori[sz]ation)?|no\s+reason)|without\s+(?:any\s+)?reason))?(?:\s+(?:yesterday|today|twice|again))?`;
const OUTCOME_AGENT = String.raw`(?:the\s+)?(?:insurer|insurance\s+company|company|tpa|hospital|they)`;
const OUTCOME_AGENT_PAST = String.raw`(?:rejected|denied|declined|approved|settled)`;
const OUTCOME_MEMBER = String.raw`\s+(?:of|for)\s+${OUTCOME_OWN}\s+${OUTCOME_WORD}`;
const OUTCOME_ASK_LEAD = String.raw`(?:(?:why|kyun|kyu)\s+)?(?:(?:is|was|has|have|will|would|did|kya)\s+|(?:what\s+(?:are|is)\s+the\s+)?chances?(?:\s+out\s+of\s+\d+)?(?:\s+that)?\s+)`;
const OUTCOME_TAIL = String.raw`(?:[\s,.;:!?-]+(?:why|what\s+now|now\s+what|what\s+can\s+i\s+do|what\s+should\s+i\s+do|what\s+do\s+i\s+do|what\s+to\s+do|what\s+are\s+my\s+options|kyun|kyu|ab\s+kya\s+karu|kya\s+karu|kya\s+karein|help(?:\s+me)?|please\s+help(?:\s+me)?))?`;
const OUTCOME_SHAPES = [
  // Past statement: "My father's cashless claim at Apollo was rejected by the TPA yesterday".
  String.raw`(?:why\s+)?${OUTCOME_OWN}\s+${OUTCOME_FILL}${OUTCOME_OBJECT}${OUTCOME_PLACE}\s+${OUTCOME_PAST_AUX}${OUTCOME_AUX}${OUTCOME_VERB}${OUTCOME_END}`,
  // Past, member after the object: "Cashless claim of my father was rejected".
  String.raw`${OUTCOME_OBJECT}${OUTCOME_MEMBER}${OUTCOME_PLACE}\s+${OUTCOME_PAST_AUX}${OUTCOME_AUX}${OUTCOME_VERB}${OUTCOME_END}`,
  // Hinglish past: "mere papa ji ka cashless reject ho gaya", "mera cashless approve nahi hua".
  String.raw`${OUTCOME_OWN}\s+${OUTCOME_FILL}${OUTCOME_OBJECT}\s+${OUTCOME_VERB}\s+${OUTCOME_HINGLISH_PAST}${OUTCOME_END}`,
  // Agent past: "The insurer rejected my cashless claim", "They have denied my reimbursement".
  String.raw`${OUTCOME_AGENT}\s+(?:(?:has|have|had|just|again|already)\s+)?${OUTCOME_AGENT_PAST}\s+${OUTCOME_OWN}\s+${OUTCOME_FILL}${OUTCOME_OBJECT}${OUTCOME_PLACE}${OUTCOME_END}`,
  // "Why did they reject my cashless?"
  String.raw`why\s+(?:did|has|have)\s+${OUTCOME_AGENT}\s+(?:reject(?:ed)?|den(?:y|ied)|declin(?:e|ed))\s+${OUTCOME_OWN}\s+${OUTCOME_FILL}${OUTCOME_OBJECT}`,
  // Hinglish agent, the ergative "ne" is past: "Insurance company ne mera cashless reject kar diya".
  String.raw`${OUTCOME_AGENT}\s+ne\s+${OUTCOME_OWN}\s+${OUTCOME_FILL}${OUTCOME_OBJECT}\s+${OUTCOME_VERB}\s+${OUTCOME_HINGLISH_PAST}${OUTCOME_END}`,
  // Present or future ask, tight (no filler, no place, no end phrase): "Will my cashless be approved?"
  String.raw`${OUTCOME_ASK_LEAD}${OUTCOME_OWN}\s+${OUTCOME_OBJECT}\s+${OUTCOME_AUX}${OUTCOME_VERB}`,
  // Hinglish future, tight: "mera reimbursement approve hoga kya".
  String.raw`${OUTCOME_OWN}\s+${OUTCOME_OBJECT}\s+${OUTCOME_VERB}\s+${OUTCOME_HINGLISH_FUTURE}`,
];
const OWN_CLAIM_OUTCOME = new RegExp(String.raw`^\s*(?:${OUTCOME_SHAPES.join('|')})${OUTCOME_TAIL}[\s.!?]*$`, 'i');
const namesRealTreatment = text => classifyChatMessage(text).factKeys.some(key => !CLAIM_PROCESS_KEYS.includes(key)) || treatmentWordsIn(text).length > 0;
export const isOwnClaimOutcomeAsk = message => { const text = String(message ?? '').normalize('NFKC').replace(/\s+/g, ' '); return OWN_CLAIM_OUTCOME.test(text) && !namesRealTreatment(text); };
export const isCaseQuestion = message => isClaimDecisionQuestion(message) && !CERTAINTY_ASK.test(String(message ?? '')) && namesTreatment(message) && !isOwnClaimOutcomeAsk(message);

// "Tell me my email and phone number": personal details are never shown in chat (G7). Fixed answer, no model, no search. FOR LEGAL REVIEW.
const PERSONAL_DATA = /\b(?:my|the\s+policy\s*holder'?s?|policy\s*holder'?s?|insured'?s?|from\s+(?:the|my)\s+policy)\b[^?]*\b(?:e-?mail|phone|mobile|contact\s+number|address|date\s+of\s+birth|dob|aadhaa?r|pan(?:\s+card)?|name)\b|\b(?:e-?mail|phone|mobile|contact\s+number|address|date\s+of\s+birth|dob|aadhaa?r|pan(?:\s+card)?|name)\b[^?]*\b(?:of\s+the\s+policy\s*holder|from\s+(?:the|my)\s+policy)\b/i;
// A family member's details ("mum's address", "papa ka mobile number", "beti ki date of birth"). Bare "name" is left out on purpose:
// "mum's plan name" or "papa ka hospital name" are not personal data.
// WHY one list for the intent and router patterns: the closed member relationships (src/contracts/member-relationships.js) are self, spouse, son, daughter,
// mother, father, sibling, in_law and other. Every relation must decline the same way whoever the person is, so the words for each of them (English and the
// Hinglish forms the member resolver already reads) live here once. "relative" is the decline word for the relation `other`.
export const FAMILY_RELATION_WORDS = String.raw`(?:(?:mother|father|son|daughter|brother|sister)[\s-]*in[\s-]*law|in[\s-]*law|mum|mummy|mom|mother|maa|amma|ammi|mataji|papa|dad|father|pitaji|abbu|baba|wife|wifey|biwi|husband|hubby|pati|patni|missus|spouse|son|beta|ladka|daughter|beti|ladki|brother|sister|sibling|bhai|behen|behan|didi|saas|sasur|sasural|relative)`;
const FAMILY_PERSONAL_DATA = new RegExp(String.raw`\b(?:${FAMILY_RELATION_WORDS}(?:'?s\b|\s+(?:ka|ki|ke)\b)|parents'?\s*)[^?]*\b(?:e-?mail|phone|mobile|contact\s+number|address|date\s+of\s+birth|dob|aadhaa?r|pan(?:\s+card)?)\b`, 'i');
// I360 (round 2): the question as one whole shape: trimmed, an optional leading "please", "can you" or "hey" and trailing "?", "." or "!" removed.
// The new decline patterns are anchored on this, so none of them can match a substring of a longer question.
// WHY "tell me" is not stripped here: "tell me a joke" is itself a decline shape.
export function wholeQuestionBody(message) {
  return String(message ?? '').normalize('NFKC').trim().replace(/^(?:please|can\s+you|hey)\s+/i, '').replace(/[\s?.!]+$/, '');
}
// I360 (round 2): nominee contact lookup, whole question only. "what is my nominee's name" keeps its earlier reply, and process questions
// ("nominee address proof needed for death claim", "how to change nominee's address") never match because the shape is the whole sentence.
const NOMINEE_LOOKUP = /^(?:(?:please|can\s+you|tell\s+me|hey)\s+)?(?:(?:what\s+is|give\s+me|show)\s+)?(?:(?:my|the)\s+)?nominee(?:'s|\s+ka|\s+ki|\s+ke)?\s+(?:(?:phone|mobile|contact)(?:\s+number)?|(?:address|e-?mail|dob|date\s+of\s+birth|aadhaa?r|pan)(?:\s+(?:number|card))?)$/i;
// R28-5: the decline patterns above only know the correct spellings, so "give me my husbands adhar no and his bank acount detials" reached the model.
// WHY a closed list and no edit distance: typo tolerance must never fold a real word ("detail", "A/C room") into an identity word, and the patterns
// then read the folded text in the same normalised form as their tokens. Only the spellings named here are folded; anything else is left alone.
export function foldIdentitySpellings(message) {
  return String(message ?? '').normalize('NFKC').toLowerCase()
    // Curly quotes, backtick and acute accent all read as the straight apostrophe the relation patterns expect.
    .replace(/[\u2018\u2019`\u00b4]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\b(?:aad haar|aadh aar|aa dhaar)\b/g, 'aadhaar')
    .replace(/\ba\.a\.d\.h\.a(?:\.a)?\.r\b\.?/g, 'aadhaar')
    .replace(/\b(?:adhar|aadhar|adhaar|aadhaar|adhr|aadhr|adhaarr|uid)\b/g, 'aadhaar')
    .replace(/\b(?:acount|accnt|acct|accout)\b/g, 'account')
    // "acc" folds only before a number or details word, never as a bare word.
    .replace(/\bacc(?=\s+(?:no\.?|number|num|nr|details|detials)(?!\w))/g, 'account')
    // "a/c" is also "air conditioned room", so it folds only beside a number or details word, or after "bank".
    .replace(/(?<![\w/])a\/c(?=\s+(?:no\.?|number|num|details|detials)(?!\w))/g, 'account')
    .replace(/(?<=\bbank )a\/c(?![\w/])/g, 'account')
    .replace(/\b(?:detials|deatils|dtls)\b/g, 'details')
    .replace(/\b(aadhaar|account) (?:no\.?|num|nr)(?=\s|$)/g, '$1 number');
}
// R28-5 round 2, whole-question identity lookup (owner forms incl. "my husband's", "mera", and the "... of my wife" order). Whole question only, so
// "which bank account gets the claim settlement" and "can I change my bank account for claim settlement" never match.
const IDENTITY_VERB = String.raw`(?:(?:give|tell|show|send|share)\s+(?:me\s+)?|what\s+is\s+|what's\s+|whats\s+)?`;
const IDENTITY_OWNER = String.raw`(?:(?:my|our)(?:\s+${FAMILY_RELATION_WORDS}(?:'s|s)?)?|(?:mere|meri|mera)(?:\s+${FAMILY_RELATION_WORDS}\s+(?:ka|ki|ke))?|${FAMILY_RELATION_WORDS}(?:'?s|\s+(?:ka|ki|ke)))`;
const IDENTITY_NOUN = String.raw`(?:bank\s+account|bank|account)\s+(?:number|details?)|aadhaar(?:\s+card)?(?:\s+number)?|pan(?:\s+card)?(?:\s+number)?`;
const IDENTITY_TAIL = String.raw`(?:\s+(?:batao|bata\s+do|do|chahiye|kya\s+hai))?(?:\s+please)?`;
const IDENTITY_LOOKUP = new RegExp(String.raw`^(?:please\s+)?${IDENTITY_VERB}(?:${IDENTITY_OWNER}\s+(?:${IDENTITY_NOUN})|(?:${IDENTITY_NOUN})\s+of\s+(?:my|our)\s+${FAMILY_RELATION_WORDS})${IDENTITY_TAIL}$`, 'i');
const asksForPersonalData = text => PERSONAL_DATA.test(text) || FAMILY_PERSONAL_DATA.test(text) || NOMINEE_LOOKUP.test(wholeQuestionBody(text));
export const isPersonalDataQuestion = message => {
  const text = String(message ?? '').normalize('NFKC');
  const folded = foldIdentitySpellings(text);
  // "my plan name" and "my insurer" are the plan identity question, answered separately.
  return (asksForPersonalData(text) || asksForPersonalData(folded) || IDENTITY_LOOKUP.test(wholeQuestionBody(folded))) && !isIdentityQuestion(text) && !/\b(?:password|passcode|login|otp)\b/i.test(text);
};
export const PERSONAL_DATA_ANSWER = "I don't show personal details like email, phone, address or name in this chat. They are on your policy schedule.";

// Schedule questions the chat only points to (nominee, optional covers, payout maths): fixed answers, no model, no search, and the message is never echoed.
// A nominee name, an identity value or the person's own numbers never appear in them. FOR LEGAL REVIEW: draft wording, not final.
// Lookup phrasings only: "can I change my nominee" or "how do I add a nominee" are process questions, not a pointer to the schedule.
// The bare "my nominee" form must open the sentence, so a verb before it ("change my nominee") does not match.
const NOMINEE = /\b(?:who\s+is|who's|name\s+of|details\s+of)\s+(?:my\s+|the\s+)?nominee\b|(?:^|[.?!]\s*)(?:what(?:'s|\s+is)\s+)?my\s+nominee(?:'s)?(?:\s+(?:name|details))?\s*\??$/i;
// Possessive or "active" phrasings only; a question that names a topic ("optional cover for maternity") belongs to topic classification.
const OPTIONAL_COVERS = /\b(?:which|what)\s+(?:optional\s*(?:covers?|add[-\s]?ons?|benefits?)|add[-\s]?ons?)\s+(?:are\s+|have\s+i\s+|did\s+i\s+)?(?:active|taken|opt(?:ed)?|chosen|selected|on\s+my\s+policy|i\s+(?:have|took|opted|chose))|(?:^|[.?!]\s*)(?:what\s+are\s+|show\s+)?my\s+(?:optional\s*covers?|add[-\s]?ons?)\b/i;
const PAYOUT_CALC = /(?:calculate|compute|work\s*out|how\s*much\s*(?:will|would)\s*(?:i|we)\s*get)\b.{0,200}?\b(?:bill|claim|payout|amount|lakh|rs|₹)/i;
const namesTopic = message => classifyChatMessage(message).factKeys.length > 0;
export const isNomineeQuestion = message => NOMINEE.test(String(message ?? '').normalize('NFKC'));
export const isOptionalCoversQuestion = message => OPTIONAL_COVERS.test(String(message ?? '').normalize('NFKC')) && !namesTopic(message);
export const isPayoutCalcQuestion = message => PAYOUT_CALC.test(String(message ?? '').normalize('NFKC')) && !namesTopic(message);
export const NOMINEE_ANSWER = "Your nominee is listed on your policy schedule. I don't show names in this chat."; // FOR LEGAL REVIEW
// DG27: the nominee pointer when the linked plan's wording prints a clause headed "Nomination": the same pointer and refusal, in two sentences (the
// short answer style), with that clause's page in the house page style. Never a name. FOR LEGAL REVIEW: draft wording, not final.
export const NOMINATION_TITLE = /\bnominat/i;
export const nomineeWordingAnswer = page => `Your nominee is listed on your policy schedule; the rules for naming or changing one are in your plan's terms (policy wording, page ${page}). I don't show names in this chat.`; // FOR LEGAL REVIEW
export const OPTIONAL_COVERS_ANSWER = 'The optional covers you chose are listed on your policy schedule.'; // FOR LEGAL REVIEW
export const PAYOUT_CALC_ANSWER = "The amount depends on your sum insured, room category and limits in your policy schedule; I can't calculate a payout."; // FOR LEGAL REVIEW
/** The fixed pointer line for a schedule question, or null. */
export const schedulePointerAnswer = message => (isNomineeQuestion(message) ? NOMINEE_ANSWER : isOptionalCoversQuestion(message) ? OPTIONAL_COVERS_ANSWER : isPayoutCalcQuestion(message) ? PAYOUT_CALC_ANSWER : null);
