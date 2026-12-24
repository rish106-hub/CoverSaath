import { assertModelTask } from './responsibility-matrix.js';
import { CLARIFY_FORBIDDEN_ASK } from '../../contracts/answer-card.js';
import { CHAT_ANSWER_BUNDLE_ALIASES, CHAT_ANSWER_BUNDLE_CONNECTIVES, CHAT_ANSWER_BUNDLE_KEYS, CHAT_ANSWER_BUNDLE_MAX_ITEMS, CHAT_ANSWER_BUNDLE_POLICIES, CHAT_ANSWER_BUNDLE_TASK, CHAT_ANSWER_MAX, CHAT_ANSWER_SENTENCES_MAX, CHAT_ANSWER_TASK, CHAT_CLARIFY_CONTEXT_HINT_MAX, CHAT_CLARIFY_CONTEXT_HINTS_MAX, CHAT_CLARIFY_HEADER_MAX, CHAT_CLARIFY_HINT_ID_PATTERN, CHAT_CLARIFY_INTRO_MAX, CHAT_CLARIFY_OPTION_DESC_MAX, CHAT_CLARIFY_OPTION_LABEL_MAX, CHAT_CLARIFY_OPTIONS_MAX, CHAT_CLARIFY_OPTIONS_MIN, CHAT_CLARIFY_PROMPT_MAX, CHAT_CLARIFY_QUESTION_ID_PATTERN, CHAT_CLARIFY_QUESTIONS_MAX, CHAT_CLARIFY_TASK, CHAT_EVIDENCE_MAX, CHAT_EVIDENCE_SPAN_MAX, CHAT_HEADLINE_MAX, CHAT_INTENTS, CHAT_MEMBER_RELATIONS, ROUTER_QUESTION_MAX, ROUTER_SOURCES, FACT_EXTRACT_TASK, GATEWAY_OUTPUT_SCHEMAS, GATEWAY_PAYLOAD_KEYS, INTENT_CLASSIFY_TASK, MAX_EMBED_TEXTS, MODEL_STATUSES, POLICY_DOC_PROSE_LINE_MAX, POLICY_DOC_PROSE_MAX_LINES, POLICY_DOC_PROSE_TASK, POLICY_DIGEST_BUILD_TASK, POLICY_DIGEST_MAX_LINES, POLICY_DIGEST_QUOTE_MAX, POLICY_DIGEST_STATEMENT_MAX, POLICY_DIGEST_SUBS, POLICY_DIGEST_GROUPS, POLICY_DIGEST_SOURCES, PRODUCT_TERMS_MAX_PAGES, PRODUCT_TERMS_MAX_ROWS, PRODUCT_TERMS_MODEL_STATUSES, PRODUCT_TERMS_PAGE_REF, PRODUCT_TERMS_PER, PRODUCT_TERMS_QUOTE_MAX, PRODUCT_TERMS_QUOTE_MIN, PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK, PRODUCT_TERMS_VALUE_KINDS, PRODUCT_TERMS_VALUE_TEXT_MAX, isGatewayTask } from './gateway-contract.js';
import { TERM_CONDITION_KEYS, TERM_KEYS } from '../../contracts/policy-terms.js';
import { EVIDENCE_INVESTIGATE_TASK, EVIDENCE_SWEEP_TASK, STRUCTURING_EXTRACT_TASK, STRUCTURING_OUTPUT_SCHEMAS, isStructuringTask } from './structuring-contract.js';

const SOURCE_STATES = Object.freeze(['known', 'unknown', 'conflict']);
const FACT_STATES = Object.freeze(['known', 'unknown', 'conflict']);
const STATEMENT_KINDS = Object.freeze(['observation', 'unknown']);
const AUTHORITY_OWNERS = Object.freeze(['household', 'employer', 'hospital', 'tpa', 'insurer', 'licensed_adviser']);

// schemaField names which chat-answer check rejected the model output (closed list CHAT_SCHEMA_FIELDS), so a failed turn can be diagnosed from the log.
function fail(code, message, field = null) {
  throw Object.assign(new Error(message), field === null ? { code } : { code, schemaField: field });
}

function exactObject(value, keys, label, field = null) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_schema', `${label} must be an object.`, field);
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    fail('invalid_schema', `${label} has missing or unexpected fields.`, field);
  }
}

function text(value, max, label, field = null) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) fail('invalid_schema', `${label} must be bounded text.`, field);
}

function boundedArray(value, min, max, label, field = null) {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail('invalid_schema', `${label} is outside its item bound.`, field);
}

const PRODUCT_TERMS_PAGE_TEXT_MAX = 16_000;
const collapseWhitespace = value => value.replace(/\s+/g, ' ').trim();

function validateCitations(citations, sourceIds, label) {
  if (!Array.isArray(citations) || citations.length === 0) fail('missing_citation', `${label} are required.`);
  boundedArray(citations, 1, 8, label);
  if (new Set(citations).size !== citations.length || citations.some(id => typeof id !== 'string' || !sourceIds.has(id))) {
    fail('missing_citation', `${label} must contain unique supplied source IDs.`);
  }
}

// Unsupported-certainty language. A model may never itself state or imply
// approval, guaranteed coverage or guaranteed payment; only the institution with
// authority can. The check applies to model-authored assertions (summaries,
// statements, unknowns, ids and unquoted values). Interrogative question
// sentences, and policy wording the model quotes verbatim from a supplied
// source, are not model assertions and are exempt. Text is normalised first
// (NFKC, format characters removed, Cyrillic/Greek look-alikes folded, Latin
// diacritics stripped) so obfuscated spellings cannot bypass the patterns.
// Optional negation within three words before a match ("shall not be liable to pay").
const NOT_NEGATED = String.raw`(?<!\b(?:not|never|no|cannot|can't|won't|isn't|aren't)\s+(?:\w+\s+){0,2})`;
const UNSUPPORTED_CERTAINTY_PATTERNS = Object.freeze([
  /\bguaranteed\s+(?:coverage|cashless|payout|payment|reimbursement)\b/i,
  /\b(?:claim|cashless)\s+(?:is\s+)?approved\b/i,
  /\binsurer\s+(?:will|must)\s+pay\b/i,
  /\bdefinitely\s+(?:covered|eligible|payable)\b/i,
  // Bare guarantee language ("guaranteed", "we guarantee").
  /\bguarantee(?:d|s)?\b/i,
  /\bwill\s+(?:definitely\s+|surely\s+|certainly\s+|always\s+)?be\s+(?:approved|sanctioned|covered|paid|reimbursed|settled|cashless)\b/i,
  /\b(?:claims?|cashless|pre-?auth(?:ori[sz]ation)?|reimbursement)\s+(?:request\s+)?(?:is\s+|are\s+|has\s+been\s+|have\s+been\s+|was\s+|were\s+)?(?:approved|sanctioned)\b/i,
  /\b(?:100|hundred)\s*(?:%|percent|per\s+cent)\s*(?:covered|coverage|cover|payable|paid|reimburs\w*|approved|cashless|claim\s+approval)\b/i,
  /\b(?:fully|completely|totally|entirely)\s+covered\s+for\s+sure\b/i,
  /\bcovered\s+for\s+sure\b/i,
  /\b(?:certainly|surely|assuredly|absolutely)\s+(?:be\s+)?(?:covered|eligible|payable|approved|paid|reimbursed)\b/i,
  /\binsurer\s+(?:will|must|shall)\s+(?:pay|approve|cover|reimburse|settle)\b/i,
  // "no / zero / nil risk of rejection".
  /\b(?:no|zero|nil|without\s+any|not\s+any)\s+(?:chance|risk|possibility|probability|scope)\s+of\s+(?:claim\s+|any\s+)?(?:rejection|denial|repudiation|being\s+(?:rejected|denied))\b/i,
  // "Your claim is assured", "assured payout"; "sum assured" is not matched.
  new RegExp(`${NOT_NEGATED}\\b(?:is|are|was|were|be|been|being|stands?|remains?)\\s+(?:fully\\s+|completely\\s+)?assured\\b`, 'i'),
  /\bassured(?:ly)?\s+(?:coverage|cover|payout|payment|approval|settlement|reimbursement|cashless)\b/i,
  // "insurer is obligated to pay", "the company is bound to settle".
  new RegExp(`${NOT_NEGATED}\\b(?:obligated|obliged|duty[- ]bound)\\s+to\\s+(?:pay|approve|cover|reimburse|settle|accept|honou?r)\\b`, 'i'),
  new RegExp(`${NOT_NEGATED}\\b(?:insurer|insurance\\s+company|company|tpa|we|they)\\s+(?:is|are|will\\s+be|shall\\s+be|would\\s+be|remains?)\\s+(?:legally\\s+)?(?:bound|liable|required|committed)\\s+to\\s+(?:pay|approve|cover|reimburse|settle|accept|honou?r)\\b`, 'i'),
  // "certain to be covered", "sure to be paid".
  new RegExp(`${NOT_NEGATED}\\b(?:certain|sure|bound|assured)\\s+to\\s+(?:be\\s+)?(?:covered|approved|paid|reimbursed|settled|accepted|sanctioned|cleared|passed)\\b`, 'i'),
  // "The claim stands approved", "deemed sanctioned".
  new RegExp(`${NOT_NEGATED}\\b(?:stands?|deemed|considered)\\s+(?:as\\s+)?(?:approved|sanctioned|accepted|cleared|settled)\\b`, 'i'),
  // Hindi (Devanagari) and Hinglish equivalents. "स्वीकृत अस्पताल" (approved
  // hospital list) is permitted wording and removed before matching.
  /गारंटी|पक्का|पक्की|मंजूर|मंज़ूर|स्वीकृत|अप्रूव/u,
  /\bpakk(?:a|i|aa)\b/i,
  /\bclaim\s+(?:pass|approve|manjoor|manzoor|sanction)\s+ho\s+(?:jayega|jaayega|jaega|jayegi|gaya|gayi)\b/i,
  /\b(?:guarantee|guaranteed)\s+(?:hai|he|h)\b/i,
  /\b(?:100\s*%|poora|pura|poori|puri)\s+(?:cover|covered|paisa)\s+(?:milega|hoga|ho\s+jayega)\b/i,
]);
// Policy feature names that legitimately contain certainty words (the registry
// parameter "Guaranteed / loyalty bonus", lifelong renewability, life-cover
// "Guaranteed Surrender Value", the "approved hospital list"), plus explicit
// negations ("not guaranteed", "no guarantee"). These are removed before
// matching; every other use of certainty language fails.
const PERMITTED_CERTAINTY_WORDING = [
  /\bguaranteed\s*(?:\/\s*loyalty\s+|cumulative\s+|loyalty\s+|no[- ]claims?\s+)?(?:bonus|renewal|renewability|lifelong\s+renewal)\b/gi,
  /\bguaranteed\s+(?:surrender\s+value|additions?|(?:lifelong|life-?long|lifetime)\s+renewab\w*)\b/gi,
  /\b(?:renewal|renewability)\s+(?:is\s+)?guaranteed(?:\s+(?:for\s+life|lifelong|for\s+lifetime))?\b/gi,
  /\b(?:lifelong|life-?long|lifetime)\s+(?:renewal|renewability)\s+(?:is\s+)?guaranteed\b/gi,
  /\b(?:not|never|no|without|cannot\s+be|can't\s+be|isn't|is\s+not|are\s+not|aren't)\s+(?:a\s+|any\s+)?guarantee(?:d|s)?\b/gi,
  /(?:स्वीकृत|मंजूर|मंज़ूर|अप्रूव्ड|अप्रूव)\s+(?:अस्पताल|अस्पतालों|नेटवर्क|सूची|प्रदाता)/gu,
];

// Look-alike letters from Cyrillic and Greek that render as Latin letters.
const CONFUSABLE_LETTERS = new Map(Object.entries({
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', һ: 'h', ԁ: 'd', ӏ: 'l', ԛ: 'q', ԝ: 'w',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
  ɑ: 'a', ɡ: 'g', ı: 'i',
}));
const CONFUSABLE_PATTERN = new RegExp(`[${[...CONFUSABLE_LETTERS.keys()].join('')}]`, 'gu');

function normalizeCertaintyText(value) {
  return String(value)
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(CONFUSABLE_PATTERN, letter => CONFUSABLE_LETTERS.get(letter))
    .normalize('NFD')
    .replace(/(?<=[A-Za-z])\p{M}+/gu, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ');
}

// Comparable form for verbatim-quote checks. Source text may be JSON-encoded.
function comparableText(value) {
  return normalizeCertaintyText(String(value).replace(/\\[nrt]/g, ' ').replace(/\\(["\\/])/g, '$1'))
    .replace(/[“”„«»]/gu, '"')
    .replace(/[‘’]/gu, "'")
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const MIN_QUOTE_LENGTH = 12;
function quotedFrom(text, sourceTexts) {
  const quote = comparableText(text).replace(/^["'\s]+/, '').replace(/(?:\.{3}|…|["'\s.,;:!])+$/u, '');
  return quote.length >= MIN_QUOTE_LENGTH && sourceTexts.some(source => source.includes(quote));
}

function hasUnsupportedCertainty(text) {
  let body = normalizeCertaintyText(text);
  for (const pattern of PERMITTED_CERTAINTY_WORDING) body = body.replace(pattern, ' ');
  return UNSUPPORTED_CERTAINTY_PATTERNS.some(pattern => pattern.test(body));
}

// Spans in quotation marks that reproduce supplied source wording are removed
// from a model-authored assertion before it is checked.
const QUOTED_SPAN = /"([^"]{1,800})"|“([^”]{1,800})”|‘([^’]{1,800})’|'([^']{1,800})'/gu;
function assertionHasUnsupportedCertainty(text, sourceTexts) {
  const withoutQuotes = normalizeCertaintyText(text).replace(QUOTED_SPAN, (match, ...groups) => {
    const quoted = groups.slice(0, 4).find(group => group !== undefined);
    return quotedFrom(quoted, sourceTexts) ? ' ' : match;
  });
  return hasUnsupportedCertainty(withoutQuotes);
}

const INTERROGATIVE_START = /^(?:is|are|was|were|will|would|can|could|does|do|did|has|have|had|should|shall|may|might|must|what|which|when|where|why|how|who|whom|whose|please|kindly|kya|kab|kaise|kitna|kitni|kaun|kyun|क्या|कब|कैसे|कितना|कितनी|कितने|कौन|किस|किसे|क्यों|कहाँ|कहां)(?![\p{L}\p{M}\p{N}])/iu;
const CONDITIONAL_QUESTION = /^(?:if|for|under|in|at|on|during|after|before|given|assuming|as|to|with|since)\b[^?]*,\s*(?:is|are|was|were|will|would|can|could|does|do|did|has|have|should|shall|may|what|which|when|where|why|how|who)\b/iu;
const TAG_QUESTION = /,\s*(?:isn't|aren't|wasn't|won't|isn't\s+it|right|correct|no|yes|ok|okay|na|hai\s+na|true)\s*\?$/iu;

// A question sentence ends with '?', opens with an interrogative (or a
// conditional clause followed by one) and is not a tag question ("..., right?").
function isQuestionSentence(sentence) {
  const trimmed = sentence.trim();
  return trimmed.endsWith('?') && !TAG_QUESTION.test(trimmed)
    && (INTERROGATIVE_START.test(trimmed) || CONDITIONAL_QUESTION.test(trimmed));
}

function questionHasUnsupportedCertainty(text, sourceTexts) {
  return normalizeCertaintyText(text).split(/(?<=[.!?।])\s+/u)
    .some(sentence => !isQuestionSentence(sentence) && assertionHasUnsupportedCertainty(sentence, sourceTexts));
}

function rejectUnsupportedClaims(task, output, input) {
  const sourceTexts = input.sources.map(source => comparableText(source.text));
  const sourceTextById = new Map(input.sources.map((source, index) => [source.id, sourceTexts[index]]));
  const requestedFields = new Set(input.context.requestedFields);
  const findings = [];
  const check = (text, kind, citations = []) => {
    if (typeof text !== 'string') return;
    if (kind === 'value') {
      // A value the model reproduces verbatim from one of its cited sources is
      // extracted evidence (unverified), not a model assertion.
      const cited = citations.map(id => sourceTextById.get(id)).filter(Boolean);
      if (quotedFrom(text, cited)) return;
    }
    const unsupported = kind === 'question'
      ? questionHasUnsupportedCertainty(text, sourceTexts)
      : assertionHasUnsupportedCertainty(text, sourceTexts);
    if (unsupported) findings.push(kind);
  };
  if (task.endsWith('_extraction')) {
    check(output.summary, 'assertion');
    for (const fact of output.facts) {
      check(fact.id, 'assertion');
      if (!requestedFields.has(fact.field)) check(fact.field, 'assertion');
      check(fact.value, 'value', fact.citations);
    }
  } else if (task === 'evidence_synthesis') {
    check(output.summary, 'assertion');
    for (const item of [...output.statements, ...output.unknowns]) {
      check(item.id, 'assertion');
      check(item.text, 'assertion');
    }
  } else if (task === 'question_drafting') {
    for (const question of output.questions) {
      check(question.id, 'assertion');
      check(question.text, 'question');
    }
  } else {
    check(JSON.stringify(output), 'assertion');
  }
  if (findings.length > 0) fail('unsupported_claim', 'Output contains unsupported insurance certainty.');
}

// Policy structuring: the payload is privacy-gated chunk text (extract) or validated readings
// (reconcile), built by code. Output is checked for shape here; the policy-structuring validator then
// decides item by item (verbatim quote, registry key, page and block), so a bad item is rejected there.
const STRUCTURING_PAYLOAD_KEYS = Object.freeze({
  [STRUCTURING_EXTRACT_TASK]: ['chunks', 'registry'],
  policy_structuring_reconcile: ['groups'],
  // Evidence-first questions: `questions` holds the single question object, `checklist` the clause kinds.
  [EVIDENCE_INVESTIGATE_TASK]: ['questions', 'checklist', 'clauses'],
  [EVIDENCE_SWEEP_TASK]: ['questions', 'findings', 'clauses'],
});
const STRUCTURING_OUTPUT_LISTS = Object.freeze({
  [STRUCTURING_EXTRACT_TASK]: 'items', policy_structuring_reconcile: 'conflicts',
  [EVIDENCE_INVESTIGATE_TASK]: 'findings', [EVIDENCE_SWEEP_TASK]: 'overrides',
});
const MAX_STRUCTURING_OUTPUT_ENTRIES = 2_000;

function validateStructuringInput(task, input) {
  exactObject(input, ['payload'], 'Structuring task input');
  exactObject(input.payload, STRUCTURING_PAYLOAD_KEYS[task], 'Structuring payload');
  for (const key of STRUCTURING_PAYLOAD_KEYS[task]) boundedArray(input.payload[key], task === STRUCTURING_EXTRACT_TASK && key === 'registry' ? 0 : 1, 500, key);
  return { input: structuredClone(input), sourceIds: new Set() };
}

function validateStructuringOutput(task, output) {
  const list = STRUCTURING_OUTPUT_LISTS[task];
  if (!output || typeof output !== 'object' || Array.isArray(output)) fail('invalid_schema', 'Structuring output must be an object.');
  boundedArray(output[list], 0, MAX_STRUCTURING_OUTPUT_ENTRIES, list);
  if (output[list].some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) fail('invalid_schema', `${list} entries must be objects.`);
  return structuredClone(output);
}

// A clarify question must not smuggle in a claim promise or buying, medical, tax or legal advice; any of these shapes rejects the whole output.
const CLARIFY_ADVICE_OR_PROMISE = Object.freeze([
  /\bclaims?\s+will\s+(?:be|get)\b/iu,
  /\byou\s+(?:will|are\s+going\s+to)\s+(?:get|receive)\s+(?:the\s+)?(?:money|payout|amount|claim|reimbursement)\b/iu,
  /\bzaroor\s+(?:milega|milegi|paas|pass|approve|hoga|honge)\b/iu,
  /\byou\s+(?:should|must|ought\s+to|need\s+to|have\s+to)\s+(?:buy|purchase|switch|port|surrender|lapse|cancel|upgrade|migrate|renew\s+with|take\s+out)\b/iu,
  /\bi\s+(?:recommend|suggest|advise)\s+(?:you\s+)?(?:to\s+)?(?:buy|switch|port|surrender|lapse|cancel|upgrade|taking|buying|switching|porting)\b/iu,
  /\b(?:better|best|wise|smart)\s+to\s+(?:buy|switch|port|surrender|lapse|cancel|upgrade)\b/iu,
  /\bconsider\s+(?:buying|switching|porting|surrendering|lapsing|cancelling|upgrading)\b/iu,
  /\b(?:take|use|stop\s+taking|skip)\s+(?:this|the|your|a)\s+(?:medicine|medication|tablet|pill|drug|dose|injection|antibiotic)s?\b/iu,
  /\b(?:you\s+(?:probably\s+)?have|diagnosed\s+with|your\s+symptoms\s+(?:suggest|indicate)|suffer(?:s|ing)?\s+from|you\s+are\s+diabetic)\b/iu,
  /\bdosage\b/iu,
  /\b(?:tax[\s-]+sav(?:ing|er)|save\s+tax|tax\s+(?:benefit|deduction|rebate|exemption)|(?:claim|get)\s+(?:a\s+)?deduction|section\s+80d|80d\s+deduction)\b/iu,
  /\b(?:you\s+should\s+(?:sue|file\s+a\s+(?:case|lawsuit|complaint\s+in\s+court))|take\s+legal\s+action|legal\s+action\s+against|sue\s+the\s+insurer)\b/iu,
]);

// Gateway tasks: the input is a sealed { payload } built by code from gated text; this checks its shape.
function validateGatewayInput(task, input) {
  exactObject(input, ['payload'], 'Gateway task input');
  const payload = input.payload;
  exactObject(payload, GATEWAY_PAYLOAD_KEYS[task], 'Gateway payload');
  if (task === CHAT_ANSWER_TASK) {
    text(payload.question, 2000, 'question');
    boundedArray(payload.history, 0, 8, 'history');
    for (const turn of payload.history) { exactObject(turn, ['role', 'text'], 'history turn'); text(turn.text, 2000, 'history text'); if (!['user', 'assistant'].includes(turn.role)) fail('invalid_schema', 'History role is invalid.'); }
    boundedArray(payload.facts, 0, 60, 'facts');
    for (const fact of payload.facts) { exactObject(fact, ['fact_id', 'label', 'value'], 'fact'); text(fact.fact_id, 64, 'fact id'); text(fact.label, 200, 'fact label'); text(fact.value, 600, 'fact value'); }
    if (new Set(payload.facts.map(fact => fact.fact_id)).size !== payload.facts.length) fail('invalid_schema', 'Fact ids must be unique.');
  } else if (task === CHAT_ANSWER_BUNDLE_TASK) {
    text(payload.question, 2000, 'question');
    boundedArray(payload.items, 1, CHAT_ANSWER_BUNDLE_MAX_ITEMS, 'items');
    for (const item of payload.items) {
      exactObject(item, ['item_id', 'key', 'policy', 'value'], 'bundle item'); text(item.value, 120, 'item value');
      if (!CHAT_ANSWER_BUNDLE_ALIASES.includes(item.item_id) || !CHAT_ANSWER_BUNDLE_KEYS.includes(item.key) || !CHAT_ANSWER_BUNDLE_POLICIES.includes(item.policy)) fail('invalid_schema', 'A bundle item code is not in its closed list.');
    }
    if (new Set(payload.items.map(item => item.item_id)).size !== payload.items.length) fail('invalid_schema', 'Bundle item ids must be unique.');
  } else if (task === CHAT_CLARIFY_TASK) {
    text(payload.question, 2000, 'question');
    boundedArray(payload.history, 0, 8, 'history');
    for (const turn of payload.history) { exactObject(turn, ['role', 'text'], 'history turn'); text(turn.text, 2000, 'history text'); if (!['user', 'assistant'].includes(turn.role)) fail('invalid_schema', 'History role is invalid.'); }
    boundedArray(payload.context_hints, 0, CHAT_CLARIFY_CONTEXT_HINTS_MAX, 'context_hints');
    for (const hint of payload.context_hints) {
      exactObject(hint, ['hint_id', 'text'], 'context hint');
      if (typeof hint.hint_id !== 'string' || !CHAT_CLARIFY_HINT_ID_PATTERN.test(hint.hint_id)) fail('invalid_schema', 'Context hint id is invalid.');
      text(hint.text, CHAT_CLARIFY_CONTEXT_HINT_MAX, 'context hint text');
    }
    if (new Set(payload.context_hints.map(hint => hint.hint_id)).size !== payload.context_hints.length) fail('invalid_schema', 'Context hint ids must be unique.');
  } else if (task === INTENT_CLASSIFY_TASK) {
    text(payload.text, 2000, 'text');
    boundedArray(payload.intents, 1, 20, 'intents');
    if (payload.intents.some(intent => !CHAT_INTENTS.includes(intent))) fail('invalid_schema', 'An intent is not in the closed list.');
  } else if (task === POLICY_DOC_PROSE_TASK) {
    boundedArray(payload.lines, 1, POLICY_DOC_PROSE_MAX_LINES, 'lines');
    for (const line of payload.lines) { exactObject(line, ['line_id', 'text'], 'prose line'); text(line.line_id, 16, 'line id'); text(line.text, POLICY_DOC_PROSE_LINE_MAX, 'line text'); }
    if (new Set(payload.lines.map(line => line.line_id)).size !== payload.lines.length) fail('invalid_schema', 'Line ids must be unique.');
  } else if (task === POLICY_DIGEST_BUILD_TASK) {
    if (!POLICY_DIGEST_GROUPS.includes(payload.group)) fail('invalid_schema', 'Digest group is not in the closed list.');
    boundedArray(payload.sections, 1, 8, 'sections');
    for (const entry of payload.sections) { exactObject(entry, ['key', 'heading', 'topics'], 'digest section'); text(entry.key, 40, 'section key'); text(entry.heading, 80, 'section heading'); boundedArray(entry.topics, 1, 20, 'topics'); entry.topics.forEach(topic => text(topic, 40, 'topic')); }
    boundedArray(payload.pages, 0, 60, 'pages');
    for (const page of payload.pages) {
      exactObject(page, ['ref', 'source', 'page', 'text'], 'digest page'); text(page.ref, 120, 'page ref'); text(page.text, 30_000, 'page text');
      if (!POLICY_DIGEST_SOURCES.includes(page.source) || !Number.isInteger(page.page) || page.page < 1) fail('invalid_schema', 'Digest page source or number is invalid.');
    }
    boundedArray(payload.own_facts, 0, 40, 'own_facts');
    for (const fact of payload.own_facts) { exactObject(fact, ['ref', 'label', 'value', 'page'], 'digest own fact'); text(fact.ref, 120, 'fact ref'); text(fact.label, 80, 'fact label'); text(fact.value, 600, 'fact value'); }
    if (payload.pages.length + payload.own_facts.length === 0) fail('invalid_schema', 'A digest call needs at least one page or fact.');
    const refs = [...payload.pages, ...payload.own_facts].map(entry => entry.ref);
    if (new Set(refs).size !== refs.length) fail('invalid_schema', 'Digest refs must be unique.');
  } else if (task === PRODUCT_TERMS_READ_A_TASK || task === PRODUCT_TERMS_READ_B_TASK) {
    boundedArray(payload.keys, 1, TERM_KEYS.length, 'keys');
    if (payload.keys.some(key => !TERM_KEYS.includes(key)) || new Set(payload.keys).size !== payload.keys.length) fail('invalid_schema', 'Term keys must be unique members of the term catalogue.');
    boundedArray(payload.pages, 1, PRODUCT_TERMS_MAX_PAGES, 'pages');
    for (const page of payload.pages) {
      exactObject(page, ['ref', 'page', 'text'], 'term page');
      if (typeof page.ref !== 'string' || !PRODUCT_TERMS_PAGE_REF.test(page.ref)) fail('invalid_schema', 'A term page ref is malformed.');
      if (!Number.isInteger(page.page) || page.page < 1) fail('invalid_schema', 'A term page number is invalid.');
      if (typeof page.text !== 'string' || page.text.length > PRODUCT_TERMS_PAGE_TEXT_MAX) fail('invalid_schema', 'Term page text must be bounded text.');
    }
    if (new Set(payload.pages.map(page => page.ref)).size !== payload.pages.length) fail('invalid_schema', 'Term page refs must be unique.');
  } else if (task === FACT_EXTRACT_TASK) {
    text(payload.text, 16_000, 'text');
    boundedArray(payload.keys, 1, 40, 'keys');
    payload.keys.forEach(key => text(key, 80, 'key'));
  } else {
    boundedArray(payload.texts, 1, MAX_EMBED_TEXTS, 'texts');
    for (const entry of payload.texts) { exactObject(entry, ['text'], 'embed text'); text(entry.text, 8_000, 'embed text'); }
  }
  return { input: structuredClone(input), sourceIds: new Set() };
}

// Printed amounts and abbreviations ("Rs. 40,000", "No. 5") hold a full stop that does not end a sentence: they are removed before counting.
const NON_TERMINAL_DOT = /\b(?:Rs|No|Dr|Mr|Mrs|Ms|approx|vs|etc|i\.e|e\.g|sr|jr)\./giu;
function countSentences(value) {
  return value.replace(NON_TERMINAL_DOT, match => match.replace(/\./g, '')).split(/(?<=[.!?])\s+(?=[\p{Lu}{"'(\u2018\u201C])/u).filter(part => part.trim() !== '').length;
}

// Conditional repair for an answer with too many sentences. Only text is removed, never reworded, and a sentence is dropped only when the whole sentence is
// pure filler (closed allow-list below). WHY an allow-list and not a block list of condition words: a block list cannot name every way to say "not covered"
// ("It isn't payable in year one", "Private rooms are disallowed", Hinglish "nahi milega"), and dropping such a sentence leaves a stronger yes. Anything that
// is not known filler keeps the reject. Characters are never cut.
// Exact filler only: no open tail, because "Please check your policy schedule for the 2-year waiting period." starts like filler and carries a condition.
export const REPAIR_FILLER = /^(?:i hope (?:this|that) helps|hope (?:this|that) helps|let me know if you (?:need|have) (?:anything else|more|any (?:other |more |further )?questions)|feel free to ask (?:more|anything else|any (?:other |more |further )?questions)|please (?:refer to|check|see) (?:your|the) (?:policy|policy schedule|schedule|policy wording|policy documents?)(?: for (?:the |more |further )?details)?|this (?:information|answer) is (?:taken from|based on) (?:your|the) (?:policy|policy schedule|policy wording|policy documents?|wording you shared))[.!]?$/i;
const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[\p{Lu}{"'(\u2018\u201C])/u;
// #393 F5: a chat answer that cites more than CHAT_EVIDENCE_MAX items, or a span longer than CHAT_EVIDENCE_SPAN_MAX, keeps its first items and a
// word-boundary prefix of each long span (still an exact substring of its fact). Every ORIGINAL item must first name a supplied fact and be an exact
// substring of it, so a trim never hides a made-up quote; any bad item returns null and the validator rejects the output as before. A factsUsed id whose
// only evidence was trimmed away is dropped. Answer text and headline are untouched. Null when nothing to trim.
export function trimChatEvidence(output, facts = []) {
  if (!output || typeof output !== 'object' || !Array.isArray(output.evidence)) return null;
  const long = item => typeof item?.span === 'string' && item.span.length > CHAT_EVIDENCE_SPAN_MAX;
  if (output.evidence.length <= CHAT_EVIDENCE_MAX && !output.evidence.some(long)) return null;
  // First entry wins, as in the validator's facts.find().
  const valueOf = new Map();
  for (const fact of Array.isArray(facts) ? facts : []) if (!valueOf.has(fact?.fact_id)) valueOf.set(fact?.fact_id, fact?.value);
  const exact = item => item && typeof item === 'object' && typeof item.span === 'string' && item.span !== '' && typeof valueOf.get(item.fact_id) === 'string' && valueOf.get(item.fact_id).includes(item.span);
  if (!output.evidence.every(exact)) return null;
  const clip = span => { const cut = span.slice(0, CHAT_EVIDENCE_SPAN_MAX); const space = cut.lastIndexOf(' '); return (space > CHAT_EVIDENCE_SPAN_MAX / 2 ? cut.slice(0, space) : cut).trimEnd(); };
  const evidence = output.evidence.slice(0, CHAT_EVIDENCE_MAX).map(item => (long(item) ? { ...item, span: clip(item.span) } : item));
  const kept = new Set(evidence.map(item => item.fact_id));
  const dropped = new Set(output.evidence.slice(CHAT_EVIDENCE_MAX).map(item => item.fact_id).filter(id => !kept.has(id)));
  const factsUsed = Array.isArray(output.factsUsed) ? output.factsUsed.filter(id => !dropped.has(id)) : output.factsUsed;
  return { ...output, evidence, factsUsed };
}

export function repairChatAnswerSentences(output) {
  if (!output || typeof output !== 'object' || typeof output.answer !== 'string') return null;
  if (countSentences(output.answer) <= CHAT_ANSWER_SENTENCES_MAX) return null;
  const original = output.answer;
  const flat = original.replace(NON_TERMINAL_DOT, match => match.replace(/\./g, ''));
  // The cut is found on the flattened text (abbreviation dots removed), then mapped back to the original by skipping the removed dots.
  const cuts = [...flat.matchAll(new RegExp(SENTENCE_BREAK.source, 'gu'))].map(match => match.index);
  if (cuts.length < CHAT_ANSWER_SENTENCES_MAX) return null;
  const flatEnd = cuts[CHAT_ANSWER_SENTENCES_MAX - 1];
  let originalIndex = 0;
  let flatIndex = 0;
  while (flatIndex < flatEnd && originalIndex < original.length) {
    if (original[originalIndex] === flat[flatIndex]) { originalIndex += 1; flatIndex += 1; } else originalIndex += 1;
  }
  const kept = original.slice(0, originalIndex).trimEnd();
  const dropped = original.slice(originalIndex).trim().split(SENTENCE_BREAK).map(part => part.trim()).filter(Boolean);
  if (kept === '' || kept.length > CHAT_ANSWER_MAX || dropped.length === 0 || !dropped.every(part => REPAIR_FILLER.test(part))) return null;
  if (countSentences(kept) > CHAT_ANSWER_SENTENCES_MAX) return null;
  return { ...output, answer: kept };
}

function validateGatewayOutput(task, output, input) {
  const chat = task === CHAT_ANSWER_TASK;
  if (!output || typeof output !== 'object' || Array.isArray(output)) fail('invalid_schema', 'Gateway output must be an object.', chat ? 'keys' : null);
  const payload = input.payload;
  if (!MODEL_STATUSES.includes(output.status)) fail('invalid_schema', 'Model output status must be extracted_unverified, conflicting or unknown.', chat ? 'status_enum' : null);
  if (task === CHAT_ANSWER_TASK) {
    exactObject(output, ['status', 'headline', 'answer', 'member', 'evidence', 'factsUsed'], 'chat answer', 'keys');
    text(output.headline, CHAT_HEADLINE_MAX, 'headline', 'headline_len');
    text(output.answer, CHAT_ANSWER_MAX, 'answer', 'answer_len');
    if (countSentences(output.answer) > CHAT_ANSWER_SENTENCES_MAX) fail('invalid_schema', `answer must be at most ${CHAT_ANSWER_SENTENCES_MAX} sentences.`, 'answer_sentences');
    // member is null or a relation from the fixed list; a name is refused. It is never compared with the question: the member travels only as a token in the
    // question, and rejecting a correct answer over this field would waste a paid call (R3 S5).
    if (output.member !== null && !CHAT_MEMBER_RELATIONS.includes(output.member)) fail('invalid_schema', 'member must be a relation from the fixed list or null.', 'member_enum');
    boundedArray(output.factsUsed, 0, 60, 'factsUsed', 'facts_bounds');
    const known = new Set(payload.facts.map(fact => fact.fact_id));
    boundedArray(output.evidence, 0, CHAT_EVIDENCE_MAX, 'evidence', 'evidence_bounds');
    for (const item of output.evidence) {
      exactObject(item, ['fact_id', 'span'], 'evidence item', 'evidence_bounds');
      text(item.span, CHAT_EVIDENCE_SPAN_MAX, 'evidence span', 'evidence_bounds');
      const supplied = payload.facts.find(fact => fact.fact_id === item.fact_id);
      if (!supplied) fail('missing_citation', 'An evidence item must name a supplied fact id.');
      // Exact characters: code later maps the span to the printed quote, so a reworded span cannot be located.
      if (!supplied.value.includes(item.span)) fail('quote_not_found', 'An evidence span must be copied exactly from the supplied text of its fact.');
    }
    if (output.factsUsed.some(id => !known.has(id)) || new Set(output.factsUsed).size !== output.factsUsed.length) fail('missing_citation', 'factsUsed must hold unique supplied fact ids.');
    if (output.status === 'extracted_unverified' && output.factsUsed.length === 0) fail('missing_citation', 'An answer must cite the facts it used.');
    const supplied = payload.facts.map(fact => comparableText(fact.value));
    if (assertionHasUnsupportedCertainty(output.answer, supplied) || assertionHasUnsupportedCertainty(output.headline, supplied)) fail('unsupported_claim', 'Output contains unsupported insurance certainty.');
  } else if (task === CHAT_ANSWER_BUNDLE_TASK) {
    exactObject(output, ['status', 'lines'], 'bundle pick');
    if (output.status === 'conflicting') fail('invalid_schema', 'A bundle pick is extracted_unverified or unknown.');
    boundedArray(output.lines, 0, CHAT_ANSWER_BUNDLE_MAX_ITEMS, 'lines');
    if (output.status === 'unknown' && output.lines.length > 0) fail('unknown_not_preserved', 'An unknown pick carries no lines.');
    const offered = new Set(payload.items.map(item => item.item_id));
    for (const line of output.lines) {
      exactObject(line, ['item', 'connective'], 'pick line');
      if (!offered.has(line.item)) fail('missing_citation', 'A pick line must name a supplied item.');
      if (line.connective !== null && !CHAT_ANSWER_BUNDLE_CONNECTIVES.includes(line.connective)) fail('invalid_schema', 'A connective is not in the closed list.');
    }
  // chat_clarify output is untrusted: re-check every field the JSON schema states, plus digits, identity asks and advice, before any of it reaches the card.
  } else if (task === CHAT_CLARIFY_TASK) {
    exactObject(output, ['status', 'intro', 'questions'], 'chat clarify');
    if (output.status === 'conflicting') fail('invalid_schema', 'Clarification status is extracted_unverified or unknown.');
    if (typeof output.intro !== 'string') fail('invalid_schema', 'intro must be a string.');
    if (!Array.isArray(output.questions)) fail('invalid_schema', 'questions must be an array.');
    if (output.status === 'unknown') {
      if (output.intro !== '' || output.questions.length > 0) fail('unknown_not_preserved', 'An unknown clarification carries empty intro and no questions.');
      return structuredClone(output);
    }
    text(output.intro, CHAT_CLARIFY_INTRO_MAX, 'intro');
    if (/\d/.test(output.intro)) fail('invalid_schema', 'Clarification intro cannot contain digits.');
    boundedArray(output.questions, 1, CHAT_CLARIFY_QUESTIONS_MAX, 'questions');
    const seenIds = new Set();
    const textsToCheck = [output.intro];
    for (const question of output.questions) {
      exactObject(question, ['id', 'header', 'prompt', 'multi_select', 'options'], 'clarify question');
      if (typeof question.id !== 'string' || !CHAT_CLARIFY_QUESTION_ID_PATTERN.test(question.id) || seenIds.has(question.id)) fail('invalid_schema', 'Question id must be unique q1..q3.');
      seenIds.add(question.id);
      text(question.header, CHAT_CLARIFY_HEADER_MAX, 'header');
      text(question.prompt, CHAT_CLARIFY_PROMPT_MAX, 'prompt');
      if (typeof question.multi_select !== 'boolean') fail('invalid_schema', 'multi_select must be boolean.');
      boundedArray(question.options, CHAT_CLARIFY_OPTIONS_MIN, CHAT_CLARIFY_OPTIONS_MAX, 'options');
      const seenLabels = new Set();
      textsToCheck.push(question.header, question.prompt);
      for (const option of question.options) {
        exactObject(option, ['label', 'description'], 'clarify option');
        text(option.label, CHAT_CLARIFY_OPTION_LABEL_MAX, 'option label');
        if (seenLabels.has(option.label)) fail('invalid_schema', 'Option labels must be unique within a question.');
        seenLabels.add(option.label);
        if (typeof option.description !== 'string' || option.description.length > CHAT_CLARIFY_OPTION_DESC_MAX) fail('invalid_schema', 'Option description must be bounded text.');
        textsToCheck.push(option.label, option.description);
      }
    }
    for (const value of textsToCheck) {
      const normalized = normalizeCertaintyText(value);
      if (CLARIFY_FORBIDDEN_ASK.test(normalized) || assertionHasUnsupportedCertainty(normalized, []) || CLARIFY_ADVICE_OR_PROMISE.some(pattern => pattern.test(normalized))) {
        fail('unsupported_claim', 'Clarification output asks for forbidden personal details or makes unsupported promises or advice.');
      }
    }
  } else if (task === INTENT_CLASSIFY_TASK) {
    exactObject(output, ['status', 'intent', 'canonical_question', 'sources'], 'intent');
    if (!payload.intents.includes(output.intent) && output.intent !== 'unknown') fail('invalid_schema', 'Intent is not one of the supplied intents.');
    if (typeof output.canonical_question !== 'string' || output.canonical_question.length > ROUTER_QUESTION_MAX) fail('invalid_schema', 'canonical_question must be bounded text.');
    boundedArray(output.sources, 0, 3, 'sources');
    if (output.sources.some(source => !ROUTER_SOURCES.includes(source)) || new Set(output.sources).size !== output.sources.length) fail('invalid_schema', 'A source is not in the closed list.');
    if (output.status === 'unknown' && (output.canonical_question !== '' || output.sources.length > 0)) fail('unknown_not_preserved', 'An unknown classification carries no question and no sources.');
    if (output.status === 'unknown' && output.intent !== 'unknown') fail('unknown_not_preserved', 'An unknown classification must carry the unknown intent.');
  } else if (task === POLICY_DOC_PROSE_TASK) {
    exactObject(output, ['status', 'lines'], 'policy prose');
    if (output.status === 'conflicting') fail('invalid_schema', 'A prose rewrite is extracted_unverified or unknown.');
    boundedArray(output.lines, 0, POLICY_DOC_PROSE_MAX_LINES, 'lines');
    const known = new Set(payload.lines.map(line => line.line_id));
    for (const line of output.lines) { exactObject(line, ['line_id', 'text'], 'prose line'); text(line.text, POLICY_DOC_PROSE_LINE_MAX, 'line text'); if (!known.has(line.line_id)) fail('missing_citation', 'A rewritten line must carry a supplied line id.'); }
    if (new Set(output.lines.map(line => line.line_id)).size !== output.lines.length) fail('invalid_schema', 'Line ids must be unique.');
    if (output.status === 'unknown' && output.lines.length > 0) fail('unknown_not_preserved', 'An unknown rewrite carries no lines.');
  } else if (task === POLICY_DIGEST_BUILD_TASK) {
    exactObject(output, ['status', 'lines', 'unknown_topics'], 'policy digest');
    if (output.status === 'conflicting') fail('invalid_schema', 'A digest build is extracted_unverified or unknown.');
    if (!Array.isArray(output.lines)) fail('invalid_schema', 'lines must be an array.');
    boundedArray(output.unknown_topics, 0, 60, 'unknown_topics');
    output.unknown_topics.forEach(topic => text(topic, 40, 'unknown topic'));
    // A bad line is dropped and counted (`lines_dropped`), not a reason to lose the whole call; the B6 line validator still re-checks every kept line.
    // Structural failures (non-object output, conflicting, unknown with lines) still fail the call.
    const goodLine = line => {
      try {
        exactObject(line, ['section', 'sub', 'topic', 'ref', 'quote', 'statement', 'status'], 'digest line');
        text(line.section, 40, 'section'); text(line.topic, 40, 'topic'); text(line.ref, 120, 'ref');
        text(line.quote, POLICY_DIGEST_QUOTE_MAX, 'quote'); text(line.statement, POLICY_DIGEST_STATEMENT_MAX, 'statement');
        if (!MODEL_STATUSES.includes(line.status)) return false;
        return line.sub === null || POLICY_DIGEST_SUBS.includes(line.sub);
      } catch { return false; }
    };
    if (output.status === 'unknown' && output.lines.length > 0) fail('unknown_not_preserved', 'An unknown digest build carries no lines.');
    const keptLines = output.lines.filter(goodLine).slice(0, POLICY_DIGEST_MAX_LINES);
    output = { ...output, lines: keptLines, lines_dropped: output.lines.length - keptLines.length };
  } else if (task === PRODUCT_TERMS_READ_A_TASK || task === PRODUCT_TERMS_READ_B_TASK) {
    exactObject(output, ['status', 'terms'], 'product terms');
    if (output.status === 'conflicting') fail('invalid_schema', 'A term read is extracted_unverified or unknown.');
    if (!Array.isArray(output.terms)) fail('invalid_schema', 'terms must be an array.');
    if (output.status === 'unknown' && output.terms.length > 0) fail('unknown_not_preserved', 'An unknown term read carries no rows.');
    // A bad row is dropped and counted (`terms_dropped`), not a reason to lose the whole call. A row survives only when its quote is in the
    // page it names, its key was asked for and its value and conditions are printed inside the quote; code re-checks the label and value later.
    const pageText = new Map(payload.pages.map(page => [page.ref, collapseWhitespace(page.text)]));
    const goodTerm = row => {
      try {
        exactObject(row, ['term_key', 'status', 'value_kind', 'value_text', 'per', 'conditions', 'page_ref', 'quote'], 'term row');
        if (!payload.keys.includes(row.term_key) || !TERM_KEYS.includes(row.term_key)) return false;
        if (!PRODUCT_TERMS_MODEL_STATUSES.includes(row.status) || !PRODUCT_TERMS_VALUE_KINDS.includes(row.value_kind)) return false;
        if (row.per !== null && !PRODUCT_TERMS_PER.includes(row.per)) return false;
        if (typeof row.page_ref !== 'string' || !pageText.has(row.page_ref)) return false;
        if (typeof row.quote !== 'string') return false;
        // Length is judged on the collapsed form, the same string the page match uses, so padding with whitespace cannot reach the minimum.
        const collapsedQuote = collapseWhitespace(row.quote);
        const quoteLength = [...collapsedQuote].length;
        if (quoteLength < PRODUCT_TERMS_QUOTE_MIN || quoteLength > PRODUCT_TERMS_QUOTE_MAX) return false;
        if (!pageText.get(row.page_ref).includes(collapsedQuote)) return false;
        if ((row.value_text === null) !== (row.value_kind === 'none')) return false;
        if (row.value_text !== null && (typeof row.value_text !== 'string' || row.value_text === '' || row.value_text.length > PRODUCT_TERMS_VALUE_TEXT_MAX || !row.quote.includes(row.value_text))) return false;
        if (!Array.isArray(row.conditions) || row.conditions.length > 3) return false;
        return row.conditions.every(condition => {
          exactObject(condition, ['key', 'text'], 'term condition');
          return TERM_CONDITION_KEYS.includes(condition.key) && typeof condition.text === 'string' && condition.text.trim() !== '' && condition.text.length <= 60 && row.quote.includes(condition.text);
        });
      } catch { return false; }
    };
    const keptTerms = output.terms.filter(goodTerm).slice(0, PRODUCT_TERMS_MAX_ROWS);
    output = { ...output, terms: keptTerms, terms_dropped: output.terms.length - keptTerms.length };
  } else if (task === FACT_EXTRACT_TASK) {
    exactObject(output, ['status', 'facts'], 'fact extraction');
    boundedArray(output.facts, 0, 40, 'facts');
    for (const fact of output.facts) {
      exactObject(fact, ['key', 'value', 'quote', 'status'], 'fact');
      if (!payload.keys.includes(fact.key) || !MODEL_STATUSES.includes(fact.status)) fail('field_not_requested', 'Fact key or status is invalid.');
      if (fact.status === 'extracted_unverified' || fact.status === 'conflicting') {
        text(fact.quote, 600, 'quote');
        if (!payload.text.includes(fact.quote)) fail('quote_not_found', 'A fact quote must appear verbatim in the supplied text.');
      }
      if (fact.status !== 'extracted_unverified' && fact.value !== null) fail('unknown_not_preserved', 'Unknown or conflicting facts must have a null value.');
      if (fact.status === 'extracted_unverified' && (typeof fact.value !== 'string' || fact.value === '' || !fact.quote.includes(fact.value))) fail('quote_not_found', 'The value must appear inside its quote.');
    }
  } else {
    exactObject(output, ['status', 'dimensions', 'vectors'], 'embedding');
    if (output.status === 'unknown') {
      if (output.vectors.length !== 0 || output.dimensions !== 0) fail('unknown_not_preserved', 'An unknown embedding carries no vectors.');
    } else if (output.vectors.length !== payload.texts.length || output.vectors.some(vector => vector.length !== output.dimensions || vector.some(value => !Number.isFinite(value)))) {
      fail('invalid_schema', 'Embedding vectors do not match the request.');
    }
  }
  return structuredClone(output);
}

export function validateTaskInput(task, input) {
  assertModelTask(task);
  if (isGatewayTask(task)) return validateGatewayInput(task, input);
  if (isStructuringTask(task)) return validateStructuringInput(task, input);
  exactObject(input, ['context', 'sources', 'upstream'], 'AI task input');
  exactObject(input.context, ['caseId', 'subjectId', 'purpose', 'requestedFields'], 'AI task context');
  text(input.context.caseId, 160, 'caseId');
  text(input.context.subjectId, 160, 'subjectId');
  text(input.context.purpose, 240, 'purpose');
  boundedArray(input.context.requestedFields, 0, 40, 'requestedFields');
  input.context.requestedFields.forEach(field => text(field, 120, 'requested field'));
  boundedArray(input.sources, 1, 30, 'sources');
  const sourceIds = new Set();
  for (const source of input.sources) {
    exactObject(source, ['id', 'version', 'page', 'text', 'status'], 'source');
    text(source.id, 160, 'source id');
    text(source.version, 120, 'source version');
    if (!(source.page === null || (Number.isInteger(source.page) && source.page >= 1))) fail('invalid_schema', 'Source page must be null or a positive integer.');
    text(source.text, 4000, 'source text');
    if (!SOURCE_STATES.includes(source.status) || sourceIds.has(source.id)) fail('invalid_schema', 'Source state or ID is invalid.');
    sourceIds.add(source.id);
  }
  if (!Array.isArray(input.upstream) || input.upstream.length > 20) fail('invalid_schema', 'upstream must be a bounded array.');
  if (Buffer.byteLength(JSON.stringify(input), 'utf8') > 48_000) fail('input_limit', 'AI task input exceeds the byte limit.');
  return { input: structuredClone(input), sourceIds };
}

function validateFacts(output, sourceIds, requestedFields) {
  exactObject(output, ['facts', 'summary'], 'extraction output');
  boundedArray(output.facts, 0, 30, 'facts');
  text(output.summary, 1200, 'summary');
  const ids = new Set();
  for (const fact of output.facts) {
    exactObject(fact, ['id', 'field', 'value', 'status', 'citations'], 'fact');
    text(fact.id, 120, 'fact id');
    text(fact.field, 120, 'fact field');
    if (ids.has(fact.id) || !FACT_STATES.includes(fact.status)) fail('invalid_schema', 'Fact ID or state is invalid.');
    if (requestedFields.length && !requestedFields.includes(fact.field)) fail('field_not_requested', `Field ${fact.field} was not requested.`);
    if (fact.value !== null && !['string', 'number', 'boolean'].includes(typeof fact.value)) fail('invalid_schema', 'Fact value must be scalar or null.');
    if (fact.status !== 'known' && fact.value !== null) fail('unknown_not_preserved', 'Unknown or conflicting facts must have a null value.');
    validateCitations(fact.citations, sourceIds, 'fact citations');
    ids.add(fact.id);
  }
}

function validateSynthesis(output, sourceIds, unknownSourceIds) {
  exactObject(output, ['statements', 'unknowns', 'summary'], 'synthesis output');
  boundedArray(output.statements, 0, 16, 'statements');
  boundedArray(output.unknowns, 0, 16, 'unknowns');
  text(output.summary, 1200, 'summary');
  for (const statement of output.statements) {
    exactObject(statement, ['id', 'text', 'kind', 'citations'], 'statement');
    text(statement.id, 120, 'statement id');
    text(statement.text, 800, 'statement text');
    if (!STATEMENT_KINDS.includes(statement.kind)) fail('invalid_schema', 'Statement kind is invalid.');
    validateCitations(statement.citations, sourceIds, 'statement citations');
  }
  const coveredUnknowns = new Set();
  for (const unknown of output.unknowns) {
    exactObject(unknown, ['id', 'text', 'citations'], 'unknown');
    text(unknown.id, 120, 'unknown id');
    text(unknown.text, 800, 'unknown text');
    validateCitations(unknown.citations, sourceIds, 'unknown citations');
    unknown.citations.forEach(id => coveredUnknowns.add(id));
  }
  if (unknownSourceIds.some(id => !coveredUnknowns.has(id))) fail('unknown_not_preserved', 'Every unknown source must remain visible in synthesis.');
}

function validateQuestions(output, sourceIds, unknownSourceIds) {
  exactObject(output, ['questions', 'unresolvedSourceIds'], 'question output');
  boundedArray(output.questions, 0, 16, 'questions');
  boundedArray(output.unresolvedSourceIds, 0, 30, 'unresolvedSourceIds');
  for (const question of output.questions) {
    exactObject(question, ['id', 'text', 'authorityOwner', 'citations'], 'question');
    text(question.id, 120, 'question id');
    text(question.text, 600, 'question text');
    if (!question.text.endsWith('?') || !AUTHORITY_OWNERS.includes(question.authorityOwner)) fail('invalid_schema', 'Question text or authority owner is invalid.');
    validateCitations(question.citations, sourceIds, 'question citations');
  }
  const unresolved = new Set(output.unresolvedSourceIds);
  if (output.unresolvedSourceIds.some(id => !sourceIds.has(id)) || unknownSourceIds.some(id => !unresolved.has(id))) {
    fail('unknown_not_preserved', 'Question output must preserve every unresolved source ID.');
  }
}

export function validateTaskOutput(task, output, input) {
  if (isGatewayTask(task)) {
    validateTaskInput(task, input);
    return validateGatewayOutput(task, output, input);
  }
  if (isStructuringTask(task)) {
    validateTaskInput(task, input);
    return validateStructuringOutput(task, output);
  }
  const { sourceIds } = validateTaskInput(task, input);
  const unknownSourceIds = input.sources.filter(source => source.status !== 'known').map(source => source.id);
  if (task.endsWith('_extraction')) validateFacts(output, sourceIds, input.context.requestedFields);
  else if (task === 'evidence_synthesis') validateSynthesis(output, sourceIds, unknownSourceIds);
  else if (task === 'question_drafting') validateQuestions(output, sourceIds, unknownSourceIds);
  rejectUnsupportedClaims(task, output, input);
  return structuredClone(output);
}

const citationsSchema = { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 160 } };
const factSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'field', 'value', 'status', 'citations'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 120 },
    field: { type: 'string', minLength: 1, maxLength: 120 },
    value: { type: ['string', 'number', 'boolean', 'null'] },
    status: { type: 'string', enum: FACT_STATES },
    citations: citationsSchema,
  },
};
const extractionSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['facts', 'summary'],
  properties: {
    facts: { type: 'array', maxItems: 30, items: factSchema },
    summary: { type: 'string', minLength: 1, maxLength: 1200 },
  },
};

export const TASK_OUTPUT_SCHEMAS = Object.freeze({
  ...STRUCTURING_OUTPUT_SCHEMAS,
  ...GATEWAY_OUTPUT_SCHEMAS,
  profile_extraction: extractionSchema,
  group_cover_extraction: extractionSchema,
  personal_cover_extraction: extractionSchema,
  evidence_synthesis: {
    type: 'object', additionalProperties: false, required: ['statements', 'unknowns', 'summary'], properties: {
      statements: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false, required: ['id', 'text', 'kind', 'citations'], properties: { id: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 800 }, kind: { type: 'string', enum: STATEMENT_KINDS }, citations: citationsSchema } } },
      unknowns: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false, required: ['id', 'text', 'citations'], properties: { id: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 800 }, citations: citationsSchema } } },
      summary: { type: 'string', minLength: 1, maxLength: 1200 },
    },
  },
  question_drafting: {
    type: 'object', additionalProperties: false, required: ['questions', 'unresolvedSourceIds'], properties: {
      questions: { type: 'array', maxItems: 16, items: { type: 'object', additionalProperties: false, required: ['id', 'text', 'authorityOwner', 'citations'], properties: { id: { type: 'string', minLength: 1, maxLength: 120 }, text: { type: 'string', minLength: 1, maxLength: 600 }, authorityOwner: { type: 'string', enum: AUTHORITY_OWNERS }, citations: citationsSchema } } },
      unresolvedSourceIds: { type: 'array', maxItems: 30, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 160 } },
    },
  },
});
