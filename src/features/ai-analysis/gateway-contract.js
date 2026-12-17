// Provider-routing gateway tasks: chat_answer, intent_classify, fact_extract, embed.
// Data only: closed vocabularies, JSON output schemas and the typed-unknown builder. Validation lives in schemas.js.
// Model output status is only extracted_unverified, conflicting or unknown (src/contracts/ai-authority.js).

export const CHAT_ANSWER_TASK = 'chat_answer';
export const CHAT_CLARIFY_TASK = 'chat_clarify';
export const INTENT_CLASSIFY_TASK = 'intent_classify';
export const FACT_EXTRACT_TASK = 'fact_extract';
export const EMBED_TASK = 'embed';
// Rewrites the wording of policy.md fact sentences. Code owns the label, quote and citation of every line (never sent).
export const POLICY_DOC_PROSE_TASK = 'policy_doc_prose';
export const POLICY_DOC_PROSE_MAX_LINES = 40;
export const POLICY_DOC_PROSE_LINE_MAX = 400;
// Builds the stored policy digest. One call covers one routed page group; code verifies every returned line (line-validator.js).
export const POLICY_DIGEST_BUILD_TASK = 'policy_digest_build';
export const POLICY_DIGEST_PROMPT_VERSION = 'policy-digest-v1';
export const POLICY_DIGEST_MAX_LINES = 20;
export const POLICY_DIGEST_QUOTE_MAX = 160;
export const POLICY_DIGEST_STATEMENT_MAX = 240;
export const POLICY_DIGEST_GROUPS = Object.freeze(['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7', 'G8', 'G9']);
export const POLICY_DIGEST_SOURCES = Object.freeze(['own_pdf', 'insurer_wording']);
export const POLICY_DIGEST_SUBS = Object.freeze(['initial', 'ped', 'specific', 'permanent', 'other']);
export const POLICY_DIGEST_REF_PATTERN = /^(?:ip|op|of):[A-Za-z0-9_.-]{1,100}(?::\d{1,5})?$/;
export const CHAT_CLARIFY_INTRO_MAX = 140;
export const CHAT_CLARIFY_QUESTIONS_MAX = 3;
export const CHAT_CLARIFY_HEADER_MAX = 24;
export const CHAT_CLARIFY_PROMPT_MAX = 140;
export const CHAT_CLARIFY_OPTIONS_MIN = 2;
export const CHAT_CLARIFY_OPTIONS_MAX = 4;
export const CHAT_CLARIFY_OPTION_LABEL_MAX = 48;
export const CHAT_CLARIFY_OPTION_DESC_MAX = 90;
export const CHAT_CLARIFY_CONTEXT_HINTS_MAX = 12;
export const CHAT_CLARIFY_CONTEXT_HINT_MAX = 300;
export const CHAT_CLARIFY_QUESTION_ID_PATTERN = /^q[1-3]$/;
export const CHAT_CLARIFY_HINT_ID_PATTERN = /^hint_[0-9a-f]{24}$/;
export const GATEWAY_TASK_LIST = Object.freeze([CHAT_ANSWER_TASK, CHAT_CLARIFY_TASK, INTENT_CLASSIFY_TASK, FACT_EXTRACT_TASK, EMBED_TASK, POLICY_DOC_PROSE_TASK, POLICY_DIGEST_BUILD_TASK]);
export function isGatewayTask(task) { return GATEWAY_TASK_LIST.includes(task); }

export const MODEL_STATUSES = Object.freeze(['extracted_unverified', 'conflicting', 'unknown']);
export const CHAT_INTENTS = Object.freeze([
  'coverage_question', 'waiting_period', 'sub_limit', 'procedure_planning', 'claim_process', 'premium_due', 'document_help', 'general', 'unknown',
]);
// Where code may look for the answer. The model only names sources from this closed list; code decides whether one is possible.
export const ROUTER_SOURCES = Object.freeze(['memory_fact', 'own_clauses', 'insurer_terms', 'holding_record', 'planner', 'history', 'out_of_scope']);
export const ROUTER_QUESTION_MAX = 300;
export const MAX_EMBED_TEXTS = 64;
export const MAX_EMBED_DIMENSIONS = 4096;

// Chat answer v6 (tests/fixtures/chat-prompt-v6-draft.md). The member is resolved by code before the model runs and reaches it only as a
// "[member:<relation>]" token inside the question (no payload slot: the privacy gate allow-list is unchanged). The model only ever returns the relation, never a name.
export const CHAT_MEMBER_RELATIONS = Object.freeze(['self', 'spouse', 'son', 'daughter', 'mother', 'father', 'sibling', 'in_law', 'other']);
export const CHAT_HEADLINE_MAX = 90;
export const CHAT_ANSWER_MAX = 280;
export const CHAT_ANSWER_SENTENCES_MAX = 2;
export const CHAT_EVIDENCE_MAX = 3;
export const CHAT_EVIDENCE_SPAN_MAX = 160;
// Closed list of the chat-answer checks that can reject with invalid_schema. It names the failing check on the log without carrying any answer text.
export const CHAT_SCHEMA_FIELDS = Object.freeze(['keys', 'status_enum', 'headline_len', 'answer_len', 'answer_sentences', 'member_enum', 'evidence_bounds', 'facts_bounds']);

export const GATEWAY_PAYLOAD_KEYS = Object.freeze({
  [CHAT_ANSWER_TASK]: ['question', 'history', 'facts'],
  [CHAT_CLARIFY_TASK]: ['question', 'history', 'context_hints'],
  [INTENT_CLASSIFY_TASK]: ['text', 'intents'],
  [FACT_EXTRACT_TASK]: ['text', 'keys'],
  [EMBED_TASK]: ['texts'],
  [POLICY_DOC_PROSE_TASK]: ['lines'],
  [POLICY_DIGEST_BUILD_TASK]: ['group', 'sections', 'pages', 'own_facts'],
});

export const GATEWAY_INSTRUCTIONS = Object.freeze({
  [CHAT_ANSWER_TASK]: 'You answer one household insurance question in plain language using only the supplied facts. Placeholders such as {{PERSON_1}} or <NAME_1> stand for redacted personal data: keep them as printed. List the fact_id of every fact you used in factsUsed. If the facts do not answer the question, set status to unknown and say what is missing. Never state a number that is not in a fact. status is extracted_unverified or unknown.',
  [CHAT_CLARIFY_TASK]: 'You help clarify an ambiguous household health insurance question by proposing 1 to 3 short, plain-language multi-option questions anchored to request.question and context_hints. Never put digits in intro, never ask for personal data or identifiers, and never give advice or claim promises. status is extracted_unverified or unknown.',
  [INTENT_CLASSIFY_TASK]: 'You read one household insurance question (it may have typos, or be Hinglish or Hindi) and return: one intent from the supplied list or unknown, the same question rewritten in plain English with no names or numbers added, and up to three sources that could answer it. The output is an unverified hint; code decides routing and never acts on it alone. status is extracted_unverified or unknown.',
  [FACT_EXTRACT_TASK]: 'You propose values for the requested fact keys from the supplied text. For each fact copy quote verbatim from the text and keep the value as printed. Omit a key the text does not state. status is extracted_unverified, conflicting (the text states two different values) or unknown.',
  [EMBED_TASK]: 'Embedding request for already gated text.',
  [POLICY_DOC_PROSE_TASK]: 'You rewrite short sentences from a household insurance summary in plainer English. For each line return the same line_id with the sentence reworded. Keep every number, amount, duration and name exactly as printed, and keep placeholders such as {{PERSON_1}} as printed. Add no fact, no advice and no opinion, and drop none. status is extracted_unverified or unknown.',
  [POLICY_DIGEST_BUILD_TASK]: 'You turn policy document pages and facts into short digest lines for the listed sections. Each line states one claim, names its section and topic from the lists in request.sections, cites exactly one ref and copies a quote verbatim from that ref. List a topic the pages do not state in unknown_topics. status is extracted_unverified or unknown.',
});

const status = { type: 'string', enum: MODEL_STATUSES };
export const GATEWAY_OUTPUT_SCHEMAS = Object.freeze({
  [CHAT_ANSWER_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'headline', 'answer', 'member', 'evidence', 'factsUsed'], properties: {
      status, headline: { type: 'string', minLength: 1, maxLength: CHAT_HEADLINE_MAX },
      answer: { type: 'string', minLength: 1, maxLength: CHAT_ANSWER_MAX },
      member: { type: ['string', 'null'], enum: [...CHAT_MEMBER_RELATIONS, null] },
      evidence: { type: 'array', maxItems: CHAT_EVIDENCE_MAX, items: {
        type: 'object', additionalProperties: false, required: ['fact_id', 'span'],
        properties: { fact_id: { type: 'string', minLength: 1, maxLength: 64 }, span: { type: 'string', minLength: 1, maxLength: CHAT_EVIDENCE_SPAN_MAX } },
      } },
      factsUsed: { type: 'array', maxItems: 60, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 64 } },
    },
  },
  // chat_clarify output: 1 to 3 tap questions with closed, length-capped options; status never 'conflicting', since a clarify question asserts nothing about the policy.
  [CHAT_CLARIFY_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'intro', 'questions'], properties: {
      status: { type: 'string', enum: ['extracted_unverified', 'unknown'] },
      intro: { type: 'string', maxLength: CHAT_CLARIFY_INTRO_MAX },
      questions: { type: 'array', maxItems: CHAT_CLARIFY_QUESTIONS_MAX, items: {
        type: 'object', additionalProperties: false, required: ['id', 'header', 'prompt', 'multi_select', 'options'],
        properties: {
          id: { type: 'string', enum: ['q1', 'q2', 'q3'] },
          header: { type: 'string', minLength: 1, maxLength: CHAT_CLARIFY_HEADER_MAX },
          prompt: { type: 'string', minLength: 1, maxLength: CHAT_CLARIFY_PROMPT_MAX },
          multi_select: { type: 'boolean' },
          options: { type: 'array', minItems: CHAT_CLARIFY_OPTIONS_MIN, maxItems: CHAT_CLARIFY_OPTIONS_MAX, items: {
            type: 'object', additionalProperties: false, required: ['label', 'description'],
            properties: {
              label: { type: 'string', minLength: 1, maxLength: CHAT_CLARIFY_OPTION_LABEL_MAX },
              description: { type: 'string', maxLength: CHAT_CLARIFY_OPTION_DESC_MAX },
            },
          } },
        },
      } },
    },
  },
  [INTENT_CLASSIFY_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'intent', 'canonical_question', 'sources'], properties: {
      status, intent: { type: 'string', enum: CHAT_INTENTS }, canonical_question: { type: 'string', maxLength: ROUTER_QUESTION_MAX },
      sources: { type: 'array', maxItems: 3, uniqueItems: true, items: { type: 'string', enum: ROUTER_SOURCES } },
    },
  },
  [FACT_EXTRACT_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'facts'], properties: {
      status,
      facts: { type: 'array', maxItems: 40, items: {
        type: 'object', additionalProperties: false, required: ['key', 'value', 'quote', 'status'],
        properties: { key: { type: 'string', minLength: 1, maxLength: 80 }, value: { type: ['string', 'null'], maxLength: 400 }, quote: { type: 'string', maxLength: 600 }, status },
      } },
    },
  },
  [POLICY_DOC_PROSE_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'lines'], properties: {
      status,
      lines: { type: 'array', maxItems: POLICY_DOC_PROSE_MAX_LINES, items: {
        type: 'object', additionalProperties: false, required: ['line_id', 'text'],
        properties: { line_id: { type: 'string', minLength: 1, maxLength: 16 }, text: { type: 'string', minLength: 1, maxLength: POLICY_DOC_PROSE_LINE_MAX } },
      } },
    },
  },
  [POLICY_DIGEST_BUILD_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'lines', 'unknown_topics'], properties: {
      status: { type: 'string', enum: ['extracted_unverified', 'unknown'] },
      lines: { type: 'array', maxItems: POLICY_DIGEST_MAX_LINES, items: {
        type: 'object', additionalProperties: false, required: ['section', 'sub', 'topic', 'ref', 'quote', 'statement', 'status'],
        properties: {
          section: { type: 'string', minLength: 1, maxLength: 40 },
          sub: { type: ['string', 'null'], enum: [...POLICY_DIGEST_SUBS, null] },
          topic: { type: 'string', minLength: 1, maxLength: 40 },
          ref: { type: 'string', minLength: 1, maxLength: 120 },
          quote: { type: 'string', minLength: 1, maxLength: POLICY_DIGEST_QUOTE_MAX },
          statement: { type: 'string', minLength: 1, maxLength: POLICY_DIGEST_STATEMENT_MAX },
          status,
        },
      } },
      unknown_topics: { type: 'array', maxItems: 60, items: { type: 'string', minLength: 1, maxLength: 40 } },
    },
  },
  [EMBED_TASK]: {
    type: 'object', additionalProperties: false, required: ['status', 'dimensions', 'vectors'], properties: {
      status, dimensions: { type: 'integer', minimum: 0, maximum: MAX_EMBED_DIMENSIONS },
      vectors: { type: 'array', maxItems: MAX_EMBED_TEXTS, items: { type: 'array', maxItems: MAX_EMBED_DIMENSIONS, items: { type: 'number' } } },
    },
  },
});

/** The typed `unknown` answer for a task: what an unconfigured or flag-off provider returns instead of calling out. */
export function unknownOutput(task) {
  switch (task) {
    case CHAT_ANSWER_TASK: return { status: 'unknown', headline: 'No model answer is available right now.', answer: 'No model answer is available right now.', member: null, evidence: [], factsUsed: [] };
    case CHAT_CLARIFY_TASK: return { status: 'unknown', intro: '', questions: [] };
    case INTENT_CLASSIFY_TASK: return { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] };
    case FACT_EXTRACT_TASK: return { status: 'unknown', facts: [] };
    case EMBED_TASK: return { status: 'unknown', dimensions: 0, vectors: [] };
    case POLICY_DOC_PROSE_TASK: return { status: 'unknown', lines: [] };
    case POLICY_DIGEST_BUILD_TASK: return { status: 'unknown', lines: [], unknown_topics: [] };
    default: throw Object.assign(new Error(`No unknown output for ${task}.`), { code: 'unsupported_ai_task' });
  }
}
