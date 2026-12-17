// answer-card/v1: the structured chat answer. The model fills only headline, explanation and condition text; the server builds
// the rest and releases a card only after src/features/chat-answer-guard passes. Copy here is not final legal wording (legalReview).
export const ANSWER_CARD_CONTRACT = 'answer-card/v1';
export const ANSWER_CARD_STATUSES = Object.freeze(['evidence_found', 'unknown', 'out_of_scope']);
export const ANSWER_CARD_VERDICTS = Object.freeze(['covered', 'not_covered', 'partly_covered', 'depends', 'unknown']);
// FOR LEGAL REVIEW: the lead shown first in a chat answer, by the card's final verdict. Code adds it from the card verdict only (never the model),
// and the answer guard rewrites it when it downgrades a verdict. `unknown` has no lead: today's not-found or value answer stands.
export const ANSWER_CARD_VERDICT_LEADS = Object.freeze({
  covered: 'Yes.',
  not_covered: 'No.',
  partly_covered: 'Depends - check with your insurer.',
  depends: 'Depends - check with your insurer.',
});
// #570: the limit class of a limit answer ("Is there a room rent limit?", "Does a co-payment apply?"). Optional and additive: `verdict` and its
// lead stay as they are, and a reader that knows `limit` reads it first. 'applies' (a printed cap or co-payment applies) pairs only with `covered`
// ("Yes."); 'none' (no limit or no co-payment for you) pairs only with `not_covered` ("No."). Absent on every other card. WHY a field and not new
// verdict classes: chat_turns.verdict is CHECK-constrained to the five classes (migration 080) and guard C9 keys on covered / not_covered.
export const ANSWER_CARD_LIMIT_CLASSES = Object.freeze(['applies', 'none']);
export const ANSWER_CARD_LIMIT_VERDICT = Object.freeze({ applies: 'covered', none: 'not_covered' });
// FOR LEGAL REVIEW: the one fixed line added to a claim-shaped verdict answer. It is the only value `card.claimNote` may hold, so the
// 280-character explanation cut can never drop it from the card.
export const FINAL_CLAIM_DECISION_LINE = "The final claim decision is your insurer's.";
export const ANSWER_CARD_CONDITION_KINDS = Object.freeze(['waiting_period', 'sublimit', 'copay', 'deductible', 'exclusion', 'room_rent', 'document_needed']);
export const ANSWER_CARD_SOURCE_TIERS = Object.freeze(['own_pdf', 'ida_wording', 'user_declaration']);
export const ANSWER_CARD_SOURCE_STATUSES = Object.freeze(['extracted_unverified', 'reviewed_reference', 'user_confirmed', 'conflicting', 'unknown']);
export const ANSWER_CARD_ACTION_KINDS = Object.freeze(['answer_question', 'find_hospital', 'upload_document', 'ask_followup', 'grievance_path', 'show_contact']);
// FOR LEGAL REVIEW: fixed labels of the show_contact action, by contact kind and purpose. None says "call": chat shows the insurer's public
// contact and never tells a person to phone anyone. The contact value itself is attached only by the answer guard, never written in text.
export const SHOW_CONTACT_LABELS = Object.freeze({
  phone: Object.freeze({ claims: 'Claims helpline', service: 'Customer care helpline' }),
  email: Object.freeze({ claims: 'Claims e-mail', service: 'Customer care e-mail' }),
});
// Kinds that may reference a trusted contact by id.
const CONTACT_ACTION_KINDS = Object.freeze(['grievance_path', 'show_contact']);
// FOR LEGAL REVIEW: the one fixed label of the follow-up action on an unknown card. Chat never tells a person to call the insurer.
export const ASK_FOLLOWUP_LABEL = 'Ask a related question';
export const ANSWER_CARD_LIMITS = Object.freeze({
  headline: 90, explanation: 280, quote: 160, label: 60, conditions: 6, sources: 8, actions: 3, followups: 3, speechWords: 25, choices: 4,
  clarifyIntro: 140, clarifyQuestions: 3, clarifyHeader: 24, clarifyPrompt: 140, clarifyOptionsMin: 2, clarifyOptionsMax: 4, clarifyOptionLabel: 48, clarifyOptionDescription: 90,
});
// Personal data / identifier asks that clarifying questions may never request.
export const CLARIFY_FORBIDDEN_ASK = /policy\s*(?:no|number)|member\s*id|\buin\b|aadhaar|aadhar|\bpan\b|phone\s*number|mobile\s*number|email\s*address|bank\s*(?:account|details)|\botp\b|full\s*name/i;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
// Limits of the e-mail draft a Depends card may carry on its e-mail show_contact action (design dep-contact D4). The question limit is the chat message
// limit (contracts/chat.js CHAT_V1_MESSAGE_MAX); the body holds it plus the fixed copy.
export const EMAIL_DRAFT_LIMITS = Object.freeze({ subject: 140, body: 2000, question: 1000 });
// Exactly { subject, body }: a one-line subject and a body, both non-empty and within the limits. No other key (no to, cc or bcc) can ride along;
// the To address is the action's own guard-attached contact.
export const isValidEmailDraft = (draft) => isObject(draft)
  && Object.keys(draft).length === 2
  && isString(draft.subject) && draft.subject.length > 0 && draft.subject.length <= EMAIL_DRAFT_LIMITS.subject && !/[\r\n]/.test(draft.subject)
  && isString(draft.body) && draft.body.length > 0 && draft.body.length <= EMAIL_DRAFT_LIMITS.body;
// Exactly { documentId, page }: no extra keys, so nothing but a document pointer can ride along in `view`.
export const isValidView = (view) => isObject(view)
  && Object.keys(view).length === 2
  && isString(view.documentId) && view.documentId.length > 0
  && Number.isInteger(view.page) && view.page >= 1;

// One reading of an open conflict the owner can tap (T3.6c). `conflictId` and `factId` are exactly what
// POST /api/v1/holdings/{id}/conflicts/{cid}/resolve takes (chosenFactId); no value rides along except the short label.
// Exactly { conflictId, factId, label, page }: no extra keys.
export const isValidChoice = (choice) => isObject(choice)
  && Object.keys(choice).length === 4
  && isString(choice.conflictId) && choice.conflictId.length > 0
  && isString(choice.factId) && choice.factId.length > 0
  && isString(choice.label) && choice.label.length > 0 && choice.label.length <= ANSWER_CARD_LIMITS.label
  && (choice.page === null || (Number.isInteger(choice.page) && choice.page >= 1));

// Dynamic context clarification shape: { intro, questions: [{ id, header, prompt, multiSelect, options: [{ label, description }] }] }.
export const isValidClarifications = (clarifications) => {
  const L = ANSWER_CARD_LIMITS;
  if (!isObject(clarifications) || Object.keys(clarifications).length !== 2) return false;
  if (!isString(clarifications.intro) || clarifications.intro.trim().length === 0 || clarifications.intro.length > L.clarifyIntro || /\d/.test(clarifications.intro)) return false;
  if (!Array.isArray(clarifications.questions) || clarifications.questions.length < 1 || clarifications.questions.length > L.clarifyQuestions) return false;
  const seenIds = new Set();
  for (const question of clarifications.questions) {
    if (!isObject(question) || Object.keys(question).length !== 5) return false;
    if (!isString(question.id) || !/^q[1-3]$/.test(question.id) || seenIds.has(question.id)) return false;
    seenIds.add(question.id);
    if (!isString(question.header) || question.header.trim().length === 0 || question.header.length > L.clarifyHeader) return false;
    if (!isString(question.prompt) || question.prompt.trim().length === 0 || question.prompt.length > L.clarifyPrompt) return false;
    if (typeof question.multiSelect !== 'boolean') return false;
    if (!Array.isArray(question.options) || question.options.length < L.clarifyOptionsMin || question.options.length > L.clarifyOptionsMax) return false;
    const seenLabels = new Set();
    for (const option of question.options) {
      if (!isObject(option) || Object.keys(option).length !== 2) return false;
      if (!isString(option.label) || option.label.trim().length === 0 || option.label.length > L.clarifyOptionLabel || seenLabels.has(option.label)) return false;
      seenLabels.add(option.label);
      if (!isString(option.description) || option.description.length > L.clarifyOptionDescription) return false;
    }
  }
  return true;
};

// Shape and size only. Whether the content is grounded is the guard's job, not this function's.
export function validateAnswerCardShape(card) {
  const errors = [];
  if (!isObject(card)) return { valid: false, errors: ['card_not_object'] };
  const L = ANSWER_CARD_LIMITS;
  if (card.contract !== ANSWER_CARD_CONTRACT) errors.push('contract');
  if (!ANSWER_CARD_STATUSES.includes(card.status)) errors.push('status');
  if (!ANSWER_CARD_VERDICTS.includes(card.verdict)) errors.push('verdict');
  if (!isString(card.headline) || card.headline.length === 0) errors.push('headline');
  else if (card.headline.length > L.headline) errors.push('headline_too_long');
  if (!isString(card.explanation)) errors.push('explanation');
  else if (card.explanation.length > L.explanation) errors.push('explanation_too_long');
  if (card.ruleResultId != null && !isString(card.ruleResultId)) errors.push('rule_result_id');
  // Optional: a limit class only on the verdict it pairs with (#570).
  if (card.limit !== undefined && (!ANSWER_CARD_LIMIT_CLASSES.includes(card.limit) || ANSWER_CARD_LIMIT_VERDICT[card.limit] !== card.verdict)) errors.push('limit');
  // Optional: present only on a claim-shaped verdict answer, and then exactly the fixed line (no model or caller text can ride in this field).
  if (card.claimNote !== undefined && card.claimNote !== FINAL_CLAIM_DECISION_LINE) errors.push('claim_note');

  const conditions = card.conditions ?? [];
  if (!Array.isArray(conditions)) errors.push('conditions');
  else {
    if (conditions.length > L.conditions) errors.push('conditions_too_many');
    conditions.forEach((condition, index) => {
      if (!isObject(condition)) return errors.push(`conditions[${index}]`);
      if (!ANSWER_CARD_CONDITION_KINDS.includes(condition.kind)) errors.push(`conditions[${index}].kind`);
      if (!isString(condition.text) || condition.text.length === 0) errors.push(`conditions[${index}].text`);
      if (!Array.isArray(condition.sourceIds) || !condition.sourceIds.every(isString)) errors.push(`conditions[${index}].sourceIds`);
    });
  }
  const sources = card.sources ?? [];
  if (!Array.isArray(sources)) errors.push('sources');
  else {
    if (sources.length > L.sources) errors.push('sources_too_many');
    sources.forEach((source, index) => {
      if (!isObject(source)) return errors.push(`sources[${index}]`);
      if (!isString(source.id) || source.id.length === 0) errors.push(`sources[${index}].id`);
      if (!Array.isArray(source.factIds) || !source.factIds.every(isString)) errors.push(`sources[${index}].factIds`);
      if (!ANSWER_CARD_SOURCE_TIERS.includes(source.tier)) errors.push(`sources[${index}].tier`);
      if (!ANSWER_CARD_SOURCE_STATUSES.includes(source.status)) errors.push(`sources[${index}].status`);
      if (!isString(source.quote)) errors.push(`sources[${index}].quote`);
      else if (source.quote.length > L.quote) errors.push(`sources[${index}].quote_too_long`);
      // Chip text shown on the card; optional so older cards stay valid.
      if (source.label != null && (!isString(source.label) || source.label.length > L.label)) errors.push(`sources[${index}].label`);
      // `view` points the PDF panel at the exact page; null when the source is not the caller's own PDF.
      if (source.view != null && !isValidView(source.view)) errors.push(`sources[${index}].view`);
      // The holding the source belongs to; optional so a source that cannot be tied to one holding stays valid.
      if (source.holdingId != null && (!isString(source.holdingId) || source.holdingId.length === 0)) errors.push(`sources[${index}].holdingId`);
    });
  }
  // Optional: only a card that answers a key with an open conflict carries choices (FOR LEGAL REVIEW: the labels are owner-facing).
  if (card.choices != null) {
    if (!Array.isArray(card.choices)) errors.push('choices');
    else {
      if (card.choices.length > L.choices) errors.push('choices_too_many');
      card.choices.forEach((choice, index) => { if (!isValidChoice(choice)) errors.push(`choices[${index}]`); });
    }
  }
  const actions = card.actions ?? [];
  if (!Array.isArray(actions)) errors.push('actions');
  else {
    if (actions.length > L.actions) errors.push('actions_too_many');
    actions.forEach((action, index) => {
      if (!isObject(action) || !ANSWER_CARD_ACTION_KINDS.includes(action.kind) || !isString(action.label)) errors.push(`actions[${index}]`);
      // An action may reference a trusted contact by id; only the guard attaches `contact` (C10 rejects a draft carrying one).
      else if (action.contactId != null && (!isString(action.contactId) || !CONTACT_ACTION_KINDS.includes(action.kind))) errors.push(`actions[${index}].contact`);
      else if (action.contact != null && (action.contactId == null || !isObject(action.contact) || !isString(action.contact.kind) || !isString(action.contact.value))) errors.push(`actions[${index}].contact`);
      // A Depends card's e-mail draft (dep-contact): only on a show_contact action that references a contact, never on a phone contact; the guard
      // alone attaches it (C10 rejects a card draft that already carries one).
      else if (action.emailDraft != null && (action.kind !== 'show_contact' || !isString(action.contactId) || (action.contact != null && action.contact.kind !== 'email') || !isValidEmailDraft(action.emailDraft))) errors.push(`actions[${index}].email_draft`);
    });
  }
  const followups = card.followups ?? [];
  if (!Array.isArray(followups) || !followups.every(isString)) errors.push('followups');
  else if (followups.length > L.followups) errors.push('followups_too_many');
  if (card.speech != null) {
    if (!isObject(card.speech) || !isString(card.speech.text)) errors.push('speech');
    else if (card.speech.text.trim().split(/\s+/).filter(Boolean).length > L.speechWords) errors.push('speech_too_long');
  }
  if (card.clarifications != null && !isValidClarifications(card.clarifications)) errors.push('clarifications');
  return { valid: errors.length === 0, errors };
}
