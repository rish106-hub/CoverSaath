import { createHash } from 'node:crypto';
import { CHAT_INPUT_KINDS, CHAT_TURN_DEADLINE, CHAT_PROCEDURE_KEYS, CHAT_THREAD_REQUEST_KEYS, CHAT_TURN_REQUEST_KEYS, CHAT_V1_MESSAGE_MAX } from '../../contracts/chat.js';
import { ANALYTICS_EVENTS } from '../../contracts/analytics-events.js';
import { CHAT_INTENTS } from '../../features/ai-analysis/gateway-contract.js';
import { gateText, gateTextForHousehold, sealModelInput } from '../../features/ai-analysis/privacy-evidence-gate.js';
import { buildDeterministicAnswer } from '../../features/insurance-rules/chat-answer.js';
import { clearsRelevanceFloor, contentTerms, expandQuery, selectClauseAnswer, selectTopicAnswers, exclusionWindows, topicPhrase } from '../../features/insurance-rules/clause-answer.js';
import { SCOPE_SENTENCE, historyAnswer, isHistoryQuestion, needsRouter, readRoute } from '../../features/insurance-rules/chat-router.js';
import { CLAIM_DECISION_ANSWER, PERSONAL_DATA_ANSWER, classifyChatMessage, isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion, REGISTRY_ID_ANSWER } from '../../features/insurance-rules/chat-intent.js';
import { formatFactValue } from '../../features/insurance-rules/fact-format.js';
import { INSURER_UNCHECKED_LABEL, modelSlotSuffix } from '../../features/insurance-rules/fact-source-label.js';
import { planProcedure, procedureInputFacts } from '../../features/insurance-rules/procedure-planning.js';
import { guardTurnAnswer, quoteFrom } from './chat-answer-card.js';
import { memoryEnabled, resolvedConfirmedFacts } from './memory-service.js';
import { insurerFactPlaces } from './fss-reference-facts.js';

// Chat v1 (complete.md 3.3, ADR 0031): threads, and turns streamed as SSE. Off unless MEMORY_ENABLED is exactly "true".
//
// A turn:
//   1. classify intent deterministically (keyword rules; a model label would only ever be a hint);
//   2. retrieve, all scoped to the household: confirmed facts (user_confirmed / reviewed_reference, including declarations) and open
//      conflicts of its holdings; then the vector top-k of memory_chunks, or, when embeddings are unavailable, a keyword match over
//      policy_clauses;
//   3. the rules engine answers waiting-period, sub-limit, room-rent and co-payment arithmetic in code (procedure-planning.js);
//   4. the model, only when CHAT_MODEL_ENABLED is "true" and the budget allows, words a short answer over REDACTED facts through the
//      model gateway (privacy gate, per-household budget, provider_calls row). Names are tokenised by the gate from its own loader and
//      restored in the reply only; no UIN, policy number or decrypted name is ever in a prompt or a response;
//   5. any refusal, unavailability or check failure falls back to the deterministic answer (chat v0 behaviour);
//   6. the exchange and its retrieval trace are stored together (sealed), then the answer is streamed.
// Every answer carries facts_used (ids of the memory rows it rests on). Model output is only extracted_unverified, conflicting or
// unknown; the answer status shown is evidence_found or unknown, decided by code.
// Wording is DRAFT and FOR LEGAL REVIEW.

const ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_FACTS_TO_MODEL = 25;
const VECTOR_K = 5;
const KEYWORD_K = 3;
const MAX_CASE_DOCUMENTS = 20;
const MAX_HOLDINGS = 20;
const DELTA_CHARS = 48;

const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const invalid = message => coded('CHAT_REQUEST_INVALID', message, 400);
const boundedMs = (raw, { min, max, fallback }) => { const n = Number(raw); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; };
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
// Provider ids the analytics allowlist knows; anything else is reported as 'none' (ADR 0033).
const ANALYTICS_PROVIDERS = ANALYTICS_EVENTS.chat_turn.provider.values;
const alias = (householdId, id) => `fact_${sha256(`${householdId}|${id}`).slice(0, 24)}`;
const only = (value, keys, name) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid(`${name} must be an object.`);
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw invalid(`${name} has an unknown field.`);
  return value;
};

// Numbers as comparable tokens: thousands separators dropped, leading zeros and trailing decimal zeros normalised.
const numbersIn = text => (String(text ?? '').replace(/\{\{[A-Z_]+\d*\}\}/g, ' ').match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(token => String(Number(token.replace(/,/g, ''))));
export function numbersSupported(answer, sources) {
  const allowed = new Set(sources.flatMap(numbersIn));
  return numbersIn(answer).every(number => allowed.has(number));
}

function validateProcedure(raw) {
  if (raw === undefined) return null;
  const body = only(raw, CHAT_PROCEDURE_KEYS, 'procedure');
  const procedure = {};
  if (body.planned_date !== undefined) {
    if (typeof body.planned_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.planned_date)) throw invalid('planned_date must be YYYY-MM-DD.');
    procedure.plannedDate = body.planned_date;
  }
  for (const [key, field, max] of [['estimated_cost_inr', 'estimatedCostMinor', 1_000_000_000], ['room_rent_per_day_inr', 'roomRentPerDayMinor', 10_000_000]]) {
    if (body[key] === undefined) continue;
    if (!Number.isInteger(body[key]) || body[key] < 0 || body[key] > max) throw invalid(`${key} must be a whole number of rupees.`);
    procedure[field] = body[key] * 100;
  }
  if (body.stay_days !== undefined) {
    if (!Number.isInteger(body.stay_days) || body.stay_days < 0 || body.stay_days > 365) throw invalid('stay_days must be 0 to 365.');
    procedure.stayDays = body.stay_days;
  }
  return procedure;
}

// ADR 0039 D9. The reply when the insurer's wording for the linked plan answers a question the person's own documents did not. The answer text comes
// first and ONE source line follows it; the text never calls insurer wording "your documents". FOR LEGAL REVIEW: draft wording, not final (ADR 0039 D9).
export const INSURER_SOURCE_LINE = "Source: the insurer's general wording for your plan, not your uploaded documents. Not a claim decision.";
// FOR LEGAL REVIEW: draft wording, not final. Used when an answer rests on the person's own document AND the insurer's wording.
export const INSURER_AND_OWN_SOURCE_LINE = "Source: your uploaded documents and the insurer's general wording for your plan. Not a claim decision.";
// FOR LEGAL REVIEW: draft wording, not final. Shown when the insurer's wording has a line that covers and a line that excludes the same thing (G9).
export const BOTH_SIDES_SENTENCE = 'The wording both covers and excludes this; ask your insurer which applies.';
// ADR 0039 addendum (2026-11-23): the label of an insurer line sent to the model. It tells the model the text is the insurer's general product text,
// not the household's document. FOR LEGAL REVIEW.
export const INSURER_MODEL_LABEL = "Insurer wording for the linked plan (general product text, not the household's uploaded document, not checked)";
// A model answer that rests on insurer lines is framed by code, never by the model: the answer, then the source line.
// Model text that rests on the insurer's lines alone and calls them the household's own document is refused (deterministic answer instead).
const OWN_DOCUMENT_CLAIM = /\byour (?:own )?(?:policy|documents?|schedule|plan document)\b/i;
export function insurerModelAnswer(text, { withOwn = false } = {}) {
  return `${String(text).trim()}\n\n${withOwn ? INSURER_AND_OWN_SOURCE_LINE : INSURER_SOURCE_LINE}`;
}
// Whole sentences of the wording, at most two, the benefit before the exclusion; a quote cut at the card limit says so with an ellipsis.
export function insurerPassageAnswer(lines) {
  const shown = lines.slice(0, 2);
  const ordered = [...shown.filter(item => !item.excluded), ...shown.filter(item => item.excluded)];
  const quotes = ordered.map(item => { const quote = quoteFrom(item.line); return quote.length < String(item.line).replace(/\s+/g, ' ').trim().length ? `"${quote}…"` : `"${quote}"`; }).join('\n');
  const conflict = shown.some(item => item.excluded) && shown.some(item => !item.excluded) ? `\n${BOTH_SIDES_SENTENCE}` : '';
  return `From the insurer's wording for your plan:\n${quotes}${conflict}\n\n${INSURER_SOURCE_LINE}`;
}

export function createChatV1Service({ chatRepository, holdingRepository, chunks, clauses, database, memory, providerConsent, gateway = null, insurerWording = null, loadKnownIdentifiers, env = process.env, clock = () => new Date(), onEvent = null }) {
  if (!providerConsent) throw new TypeError('A provider consent resolver is required.');
  const requireEnabled = () => { if (!memoryEnabled(env)) throw coded('MEMORY_DISABLED', 'Memory is disabled.', 503); };
  const voiceAudioRetained = () => env.VOICE_AUDIO_RETAIN === 'true';

  // The insurer and plan names the person confirmed (policy_profiles, sealed), one line per holding. No model, no passage search; never a UIN.
  async function holdingNameLines({ householdId, holdingIds }) {
    const holdings = [];
    for (const holdingId of holdingIds) { const holding = await holdingRepository.getHolding({ householdId, holdingId }); if (holding) holdings.push(holding); }
    const names = await holdingRepository.confirmedNames({ householdId, holdings });
    const lines = [];
    for (const holding of holdings) {
      const named = names.get(holding.id);
      if (named?.insurerName || named?.productName) lines.push(`- From the plan you confirmed: ${[named.insurerName, named.productName].filter(Boolean).join(' - ')}.`);
    }
    return lines.length > 0 ? lines : ['- You have not confirmed which insurer and plan this is yet. Confirm it on the Add a cover page, then ask again.'];
  }

  // The facts, conflicts and holdings in scope of a thread.
  async function gatherContext({ householdId, thread, mayReadFacts }) {
    const holdingRows = thread.holdingId ? [{ id: thread.holdingId }]
      : await database.many(`SELECT id FROM policy_holdings WHERE household_id = ? AND status IN ('parsed', 'conflicts', 'ready') ORDER BY created_at, id LIMIT ?`, [householdId, MAX_HOLDINGS]);
    const facts = [];
    const conflicts = [];
    const documents = [];
    const places = new Map();
    for (const { id: holdingId } of holdingRows) {
      // Audit F7: holding facts and conflicts are owner-only (holding-facts-routes.js); a non-owner member gets neither here.
      if (!mayReadFacts) {
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (holding?.documentId) documents.push({ holdingId, documentId: holding.documentId });
        continue;
      }
      const rows = await holdingRepository.currentMemory({ householdId, holdingId });
      // Own-document readings still unverified are served too, with their status kept (never presented as confirmed).
      const insurerPlaces = insurerFactPlaces(rows);
      for (const fact of resolvedConfirmedFacts(rows, { includeUnverified: true })) {
        // ADR 0036 D6: an unchecked insurer fact is served (and cited) only with its insurer page and quote; with no quote it is not cited at all.
        if (fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified' && !insurerPlaces.get(fact.sourceIds[0])?.quote) continue;
        facts.push({ ...fact, holdingId });
      }
      for (const [id, place] of await holdingRepository.ownFactSources({ householdId, rows })) places.set(id, place);
      for (const [id, place] of insurerPlaces) places.set(id, place);
      for (const conflict of await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true })) conflicts.push({ id: conflict.id, factKey: conflict.factKey, holdingId });
      const holding = await holdingRepository.getHolding({ householdId, holdingId });
      if (holding?.documentId) documents.push({ holdingId, documentId: holding.documentId });
      // Documents linked to the holding (its wording, endorsements) are searched too.
      for (const linked of await holdingRepository.linkedDocuments({ householdId, holdingId })) documents.push({ holdingId, documentId: linked.documentId });
    }
    // A holding whose plan the person has not confirmed yet has no facts in scope: chat says so instead of searching passages (a heading is not an answer).
    const awaiting = mayReadFacts && (await database.many(`SELECT id FROM policy_holdings WHERE household_id = ? AND status IN ('uploaded', 'insurer_pending', 'product_reported') ORDER BY created_at, id LIMIT ?`, [householdId, MAX_HOLDINGS])).some(row => !thread.holdingId || row.id === thread.holdingId);
    return { holdingIds: holdingRows.map(row => row.id), facts, conflicts, documents, places, awaiting };
  }

  // Wording of the case: the holding's own document (the schedule) and every other active document of the same household case (the T&C
  // wording uploaded beside it). Household and case scoped; ranked in code (clause-repository.js), no provider involved. Hits carry their own document id.
  async function keywordClauses({ householdId, documents, message }) {
    if (!clauses) return [];
    const found = [];
    const searched = new Set();
    for (const { documentId } of documents) {
      const row = await database.one(`SELECT case_id FROM document_uploads WHERE id = ? AND household_id = ? AND lifecycle_state = 'active'`, [documentId, householdId]);
      if (!row?.case_id || searched.has(row.case_id)) continue;
      searched.add(row.case_id);
      // A document whose clauses were never derived (memorise ran without embeddings) is derived now, once; a failure leaves the search as is.
      try { await memory.ensureDocumentClauses?.({ householdId, documentId }); } catch { /* retrieval falls back to the clauses that exist */ }
      const siblings = await database.many(`SELECT id FROM document_uploads WHERE household_id = ? AND case_id = ? AND lifecycle_state = 'active' ORDER BY id LIMIT ?`, [householdId, row.case_id, MAX_CASE_DOCUMENTS]);
      const documentIds = [...new Set([documentId, ...siblings.map(item => item.id)])];
      const hits = await clauses.searchClauses({ householdId, caseId: row.case_id, documentIds, query: expandQuery(message), limit: KEYWORD_K });
      for (const hit of hits) found.push({ id: hit.clauseId, documentId: hit.documentId, page: hit.page ?? null, text: hit.text, kind: hit.kind, sectionPath: hit.sectionPath, blockIndexes: hit.blockIndexes });
    }
    return found.slice(0, KEYWORD_K);
  }

  // Audit F5 + owner scope: a wording answer names the policy document and page it rests on. Pages come from policy_clauses; a stored passage
  // knows its clause only by hash (memory-service.js), so the hash is matched here. Ids shown are document ids, never text.
  async function wordingSources({ householdId, passageList, clauseList }) {
    const out = [];
    const seen = new Set();
    const push = (documentId, page, ref, blockIndex = null) => { const key = `${documentId}|${page}|${ref}`; if (documentId && !seen.has(key)) { seen.add(key); out.push({ kind: 'wording', document_id: documentId, page, ref, ...(Number.isInteger(blockIndex) ? { block_index: blockIndex } : {}) }); } };
    for (const clause of clauseList) push(clause.documentId, clause.page, `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`, clause.blockIndex);
    const byDocument = new Map();
    for (const passage of passageList.filter(item => item.scope === 'own_pdf' && item.sourceDocumentId)) {
      if (!byDocument.has(passage.sourceDocumentId)) {
        const rows = await database.many(`SELECT id, page FROM policy_clauses WHERE household_id = ? AND document_id = ?`, [householdId, passage.sourceDocumentId]);
        byDocument.set(passage.sourceDocumentId, new Map(rows.map(row => [`clause:${createHash('sha256').update(row.id).digest('hex').slice(0, 32)}`, row.page ?? null])));
      }
      push(passage.sourceDocumentId, byDocument.get(passage.sourceDocumentId).get(passage.sourceRef) ?? null, passage.sourceRef);
    }
    return out;
  }

  // Each provider in the failover chain needs its own current exact grant (resolved here, re-checked right before that dispatch: audit F1);
  // a provider without one is skipped, never sent to. The commit re-checks the winning provider's grant again inside the transaction.
  const chatAuthorizer = ({ householdId, adultId }) => async provider => {
    const grantId = await providerConsent.resolve({ householdId, adultId, kind: 'chat', provider });
    if (!grantId) return null;
    await providerConsent.require({ householdId, adultId, grantId, kind: 'chat', provider });
    return { grantId };
  };

  // ADR 0038: one small model call that rewrites the question in plain English and names the sources that could answer it. The question goes
  // through the household privacy gate like an answer turn; the output is validated by the gateway and again by readRoute. Any failure
  // (flag off, no grant, busy, refusal, bad shape) returns null and the keyword path runs unchanged.
  async function routeQuestion({ householdId, adultId, message, startedAt, signal }) {
    if (!gateway?.enabled || !gateway.callRouted) return null;
    try {
      let memoLoad;
      const gated = (await gateTextForHousehold(message, { householdId, loadKnownIdentifiers: () => (memoLoad ??= loadKnownIdentifiers(householdId)) })).gated;
      const input = sealModelInput('intent_classify', { payload: { text: gated, intents: [...CHAT_INTENTS] } });
      const result = await gateway.callRouted({ task: 'intent_classify', input, householdId, signal, authorize: chatAuthorizer({ householdId, adultId }) });
      if (result.metadata.calls === 0) return null;
      return readRoute(result.output);
    } catch (error) {
      try { onEvent?.({ event: 'chat_router_failed', code: /^[A-Za-z][A-Za-z0-9_]{2,63}$/.test(error?.code ?? '') ? error.code : 'ROUTER_FAILED', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      return null;
    }
  }

  // Words a short answer over redacted facts. Resolves { text, factsUsed, meta } or null (use the deterministic answer).
  async function modelAnswer({ householdId, adultId, message, history, context, relevant, plan, passages, startedAt, signal, deadlineAt = null }) {
    if (!gateway?.enabled) return null;
    let memoLoad;
    const loader = () => (memoLoad ??= loadKnownIdentifiers(householdId));
    let question;
    try { question = await gateTextForHousehold(message, { householdId, loadKnownIdentifiers: loader }); } catch (error) {
      if (['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED'].includes(error?.code)) return null;
      throw error;
    }
    const aliasToFact = new Map();
    const slots = [];
    const addSlot = async ({ id, label, value, fact = null, checkFactIds = null }) => {
      const key = alias(householdId, id);
      aliasToFact.set(key, { fact, checkFactIds, text: value });
      slots.push({ fact_id: key, label: gateText(label, { knownIdentifiers: [] }), value: (await gateTextForHousehold(value, { householdId, loadKnownIdentifiers: loader })).gated });
    };
    for (const fact of relevant.slice(0, MAX_FACTS_TO_MODEL)) {
      const value = formatFactValue(fact.entry.type, fact.value);
      // The model is told, in the label, that a reading from the household's own document is not confirmed.
      if (value !== null) await addSlot({ id: fact.sourceIds[0], label: modelSlotSuffix(fact) ? `${fact.entry.label} ${modelSlotSuffix(fact)}` : fact.entry.label, value, fact });
    }
    for (const check of plan?.checks ?? []) await addSlot({ id: `check:${check.id}`, label: 'Planning check (computed)', value: check.detail, checkFactIds: check.factIds });
    for (const passage of passages) {
      const key = alias(householdId, passage.id);
      if (passage.unredacted) {
        // A clause window read straight from the OCR text was never redacted: it goes through the household gate (names, contacts and
        // the household's known identifiers are tokenised); a window the gate refuses is not sent.
        let gated;
        try { gated = (await gateTextForHousehold(passage.text, { householdId, loadKnownIdentifiers: loader })).gated; } catch (error) {
          if (['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED'].includes(error?.code)) continue;
          throw error;
        }
        aliasToFact.set(key, { chunkId: passage.id, text: passage.text });
        slots.push({ fact_id: key, label: gateText(passage.scope === 'ida_wording' ? INSURER_MODEL_LABEL : 'Policy passage', { knownIdentifiers: [] }), value: gated });
        continue;
      }
      // Stored passages were redacted at write time; their tokens are renamed so they never rehydrate as this question's people.
      const text = passage.text.replace(/\{\{([A-Z][A-Z_]*_\d+)\}\}/g, '{{PASSAGE_$1}}');
      aliasToFact.set(key, { chunkId: passage.id, text: passage.text });
      slots.push({ fact_id: key, label: gateText('Policy passage', { knownIdentifiers: [] }), value: gateText(text, { regate: true, knownIdentifiers: [] }) });
    }
    const historyGated = [];
    for (const turn of history) {
      try { historyGated.push({ role: turn.role, text: (await gateTextForHousehold(turn.text, { householdId, loadKnownIdentifiers: loader })).gated }); } catch { /* a turn the gate refuses is left out */ }
    }
    const input = sealModelInput('chat_answer', { payload: { question: question.gated, history: historyGated, facts: slots } });
    const redactedPromptHash = sha256(JSON.stringify({ q: question.gated.text, h: historyGated.map(turn => turn.text.text), f: slots.map(slot => [slot.fact_id, slot.label.text, slot.value.text]) }));
    let result;
    const authorize = chatAuthorizer({ householdId, adultId });
    try {
      if (gateway.callRouted) result = await gateway.callRouted({ task: 'chat_answer', input, householdId, signal, authorize, retryTransient: true, deadlineAt });
      else {
        // A gateway without a failover chain (a test fixture): one call, still under the anthropic grant.
        const authorization = await authorize('anthropic');
        if (!authorization) return { failed: 'consent_required' };
        result = { ...(await gateway.call({ task: 'chat_answer', input, householdId, signal })), authorization };
      }
    } catch (error) {
      if (error?.code) return { failed: error.code };
      throw error;
    }
    if (result.metadata.calls === 0 || result.output.status !== 'extracted_unverified') return { failed: result.metadata.unavailableReason ?? 'model_unknown' };
    const usedFacts = [];
    const usedChunks = [];
    for (const key of result.output.factsUsed) {
      const entry = aliasToFact.get(key);
      if (entry?.fact) usedFacts.push(entry.fact);
      else if (entry?.chunkId) usedChunks.push(entry.chunkId);
      else if (entry?.checkFactIds) for (const id of entry.checkFactIds) { const f = context.facts.find(item => item.sourceIds.includes(id)); if (f && !usedFacts.includes(f)) usedFacts.push(f); }
    }
    // Audit F5: code, not the model, decides that the cited evidence supports the numbers. Every number in the answer must appear in
    // the formatted value of a cited fact or passage, or in a computed check; otherwise the deterministic answer stands.
    const allowed = [...result.output.factsUsed.map(key => aliasToFact.get(key)?.text ?? ''), ...(plan?.checks ?? []).map(check => check.detail)];
    const answerText = question.rehydrate(result.output.answer);
    if (!numbersSupported(answerText, allowed)) return { failed: 'numbers_unverified' };
    return {
      text: answerText, usedFacts, usedChunks, redactedPromptHash, grantId: result.authorization?.grantId ?? null,
      meta: { provider: result.metadata.provider, model: result.metadata.model, tokensIn: result.metadata.inputTokens, tokensOut: result.metadata.outputTokens, costUsd: result.metadata.costUsd, latencyMs: Date.now() - startedAt },
    };
  }

  const factView = fact => ({
    fact_id: fact.sourceIds[0], fact_key: fact.factKey, label: fact.entry.label, status: fact.status, source_tier: fact.sourceTier,
    value_text: formatFactValue(fact.entry.type, fact.value), holding_id: fact.holdingId, check_with_insurer: fact.checkWithInsurer,
  });

  return Object.freeze({
    enabled: () => memoryEnabled(env),

    async createThread({ principal, body }) {
      requireEnabled();
      const input = only(body, CHAT_THREAD_REQUEST_KEYS, 'The request');
      if (typeof input.household_id !== 'string' || !ID.test(input.household_id)) throw invalid('household_id is required.');
      if (input.holding_id !== undefined && (typeof input.holding_id !== 'string' || !ID.test(input.holding_id))) throw invalid('holding_id is invalid.');
      const thread = await chatRepository.createThread({ householdId: input.household_id, adultId: principal.adultId, holdingId: input.holding_id ?? null });
      return { thread: { id: thread.id, household_id: thread.householdId, holding_id: thread.holdingId, created_at: thread.createdAt } };
    },

    /**
     * Validates and authorises a turn, then returns { run(emit) }. Throws (a JSON error) before the stream opens. run() never throws:
     * a failure after this point is one `error` event.
     */
    async startTurn({ principal, threadId, body }) {
      requireEnabled();
      if (typeof threadId !== 'string' || !ID.test(threadId)) throw coded('CHAT_THREAD_NOT_FOUND', 'The chat thread was not found.', 404);
      const input = only(body, CHAT_TURN_REQUEST_KEYS, 'The request');
      const message = typeof input.message === 'string' ? input.message.normalize('NFKC').trim() : '';
      if (message === '' || message.length > CHAT_V1_MESSAGE_MAX) throw invalid(`message must be 1 to ${CHAT_V1_MESSAGE_MAX} characters.`);
      const inputKind = input.input_kind ?? 'text';
      if (!CHAT_INPUT_KINDS.includes(inputKind)) throw invalid('input_kind is invalid.');
      if (input.audio_document_id !== undefined && (inputKind !== 'voice' || typeof input.audio_document_id !== 'string' || !ID.test(input.audio_document_id))) throw invalid('audio_document_id belongs to a voice turn.');
      const procedure = validateProcedure(input.procedure);
      const thread = await chatRepository.getThread({ threadId, adultId: principal.adultId, write: true });
      const householdId = thread.householdId;
      // The audio is kept only under VOICE_AUDIO_RETAIN exactly "true", and only if it is an active document of this household (ADR 0029).
      let audioDocumentId = null;
      if (inputKind === 'voice' && input.audio_document_id && voiceAudioRetained()) {
        const doc = await database.one(`SELECT id FROM document_uploads WHERE id = ? AND household_id = ? AND lifecycle_state = 'active'`, [input.audio_document_id, householdId]);
        if (!doc) throw coded('DOCUMENT_NOT_FOUND', 'The document was not found.', 404);
        audioDocumentId = doc.id;
      }

      return {
        // Per-turn deadline (#200): CHAT_TURN_DEADLINE_MS. On expiry the model calls are aborted, nothing is stored, and the stream
        // gets one coded CHAT_TURN_TIMEOUT error event. A heartbeat event keeps the stream visibly alive while the turn works.
        async run(emit) {
          const deadlineMs = boundedMs(env.CHAT_TURN_DEADLINE_MS, CHAT_TURN_DEADLINE.deadlineMs);
          const heartbeatMs = boundedMs(env.CHAT_HEARTBEAT_MS, CHAT_TURN_DEADLINE.heartbeatMs);
          const controller = new AbortController();
          const state = { closed: false, committing: false, deadlineAt: Date.now() + deadlineMs };
          const safeEmit = (event, data) => { if (!state.closed) emit(event, data); };
          safeEmit('heartbeat', {});
          const beat = setInterval(() => safeEmit('heartbeat', {}), heartbeatMs);
          let timer;
          const expired = new Promise(resolve => {
            timer = setTimeout(() => {
              // A commit already underway finishes (it is one short transaction); the answer is then real, not partial.
              if (state.committing) return;
              state.closed = true;
              controller.abort(coded('CHAT_TURN_TIMEOUT', 'The turn took too long.', 504));
              try { onEvent?.({ event: 'chat_turn_failed', code: 'CHAT_TURN_TIMEOUT', errorName: null, latencyMs: deadlineMs }); } catch { /* logging never breaks a turn */ }
              emit('error', { code: 'CHAT_TURN_TIMEOUT' });
              resolve(null);
            }, deadlineMs);
          });
          try {
            const turn = this.execute(safeEmit, controller.signal, state);
            turn.catch(() => {});
            return await Promise.race([turn, expired]);
          } finally { clearInterval(beat); clearTimeout(timer); state.closed = true; }
        },
        async execute(emit, signal, state) {
          const startedAt = Date.now();
          try {
            let { intent, factKeys, primaryKeys } = classifyChatMessage(message, { hasProcedure: procedure !== null });
            const history = await chatRepository.recentTurns({ householdId, threadId });
            // ADR 0038: only when the free keyword path is unsure (no topic, or not plain ASCII), and never for the fixed registry-id answer.
            let route = null;
            if (env.CHAT_ROUTER_ENABLED === 'true' && !isRegistryIdQuestion(message) && !isClaimDecisionQuestion(message) && !isPersonalDataQuestion(message) && !isIdentityQuestion(message) && !isHistoryQuestion(message) && needsRouter({ message, factKeys, hasProcedure: procedure !== null })) {
              route = await routeQuestion({ householdId, adultId: principal.adultId, message, startedAt, signal });
              if (route?.canonical) ({ intent, factKeys, primaryKeys } = classifyChatMessage(route.canonical, { hasProcedure: procedure !== null }));
            }
            // The plain-English question the retrieval below works on; the stored and shown turn stays the person's own words.
            const asked = route?.canonical || message;
            const mayReadFacts = await chatRepository.mayReadHoldingFacts({ householdId, adultId: principal.adultId });
            const context = await gatherContext({ householdId, thread, mayReadFacts });
            const conflictKeys = new Set(context.conflicts.map(item => item.factKey));
            const byKey = new Set(factKeys);
            const routedOnly = source => route !== null && route.sources[0] === source && factKeys.length === 0;
            let holdingLines;
            if (isRegistryIdQuestion(asked)) holdingLines = [REGISTRY_ID_ANSWER];
            else if (isClaimDecisionQuestion(asked)) holdingLines = [CLAIM_DECISION_ANSWER];
            else if (isPersonalDataQuestion(asked)) holdingLines = [PERSONAL_DATA_ANSWER];
            else if (mayReadFacts && isIdentityQuestion(asked) && context.holdingIds.length > 0) holdingLines = await holdingNameLines({ householdId, holdingIds: context.holdingIds });
            else if (isHistoryQuestion(asked) || routedOnly('history')) holdingLines = [historyAnswer(history)];
            else if (routedOnly('out_of_scope')) holdingLines = [SCOPE_SENTENCE];
            else holdingLines = [];
            const awaitingPlan = mayReadFacts && context.facts.length === 0 && context.awaiting === true && intent !== 'procedure_planning';
            const relevant = intent === 'procedure_planning' ? procedureInputFacts(context.facts) : [...context.facts.filter(fact => byKey.has(fact.factKey)), ...context.facts.filter(fact => !byKey.has(fact.factKey))];
            const plan = intent === 'procedure_planning'
              ? planProcedure({ facts: Object.fromEntries(procedureInputFacts(context.facts).map(fact => [fact.factKey, { id: fact.sourceIds[0], status: fact.status, value: fact.value }])), procedure: procedure ?? {} }) : null;

            // Retrieval beyond facts: vector top-k, else a keyword match over clauses (only when no confirmed fact answers the topic).
            let mode = 'facts_only';
            let passages = [];
            // A general waiting-period question names three facts (initial, pre-existing, specific disease). The specific-disease one has no
            // extractor, so the facts that ARE known answer it in code and the answer says plainly what was not found (no model, no search).
            const hasFact = key => context.facts.some(fact => fact.factKey === key);
            // Only a fact of the topic the question is about answers it (G4): a fact of a neighbouring topic is not an answer.
            const answersTopic = primaryKeys.some(hasFact);
            // Only the all-waiting-periods question: a question naming one (pre-existing, initial, maternity) keeps its normal path.
            const generalWaiting = intent === 'waiting_period' && factKeys.includes('waiting_specific') && answersTopic && !/pre-?\s?existing|\bped\b|initial|30[-\s]?day|first\s*30|maternity|delivery|pregnan/i.test(asked);
            if (mayReadFacts && !answersTopic && !awaitingPlan && holdingLines.length === 0 && intent !== 'procedure_planning') { // passages embed confirmed facts: owner only (audit F7)
              // An embedding failure is not a turn failure: it leaves the vector undefined and the keyword path below answers.
              let vector = null;
              try { vector = await memory.embedQuery({ householdId, adultId: principal.adultId, text: asked }); } catch (error) {
                vector = null;
                // One coded operational line (fixed shape): never the message, the query or any identifier. Behaviour is unchanged.
                try { onEvent?.({ event: 'chat_embed_failed', code: /^[A-Z][A-Z0-9_]{2,63}$/.test(error?.code ?? '') ? error.code : 'EMBED_FAILED' }); } catch { /* logging never breaks a turn */ }
              }
              if (vector) {
                // Relevance floor: a passage must carry the question's content terms; weak vector neighbours are dropped, not shown.
                passages = (await chunks.search({ householdId, holdingIds: context.holdingIds.length ? context.holdingIds : null, embedding: vector, limit: VECTOR_K })).filter(item => clearsRelevanceFloor(asked, item.text));
                // Zero vector hits fall through to the keyword path (same household scope); only a vector that found passages stays 'vector'.
                if (passages.length > 0) mode = 'vector';
              }
            }
            // "What is not covered?" has no content term: the exclusion clauses themselves answer it.
            const generalExclusion = factKeys.includes('clause_exclusion') && contentTerms(asked).every(term => /^exclu/.test(term));
            let clauseHits = [];
            let missingTopics = [];
            let searchedClauses = false;
            if (mode !== 'vector' && !answersTopic && !awaitingPlan && holdingLines.length === 0 && context.documents.length > 0 && intent !== 'procedure_planning') {
              const candidates = await keywordClauses({ householdId, documents: context.documents, message: generalExclusion ? 'exclusions excluded not covered permanent exclusion' : asked });
              if (generalExclusion) {
                // "What is not covered?": the exclusion clauses themselves, three at most.
                clauseHits = exclusionWindows(candidates).map(item => ({ ...item.clause, window: item.window, excluded: true, blockIndex: item.blockIndex }));
                searchedClauses = true;
              } else {
                // Clause level: only the best sentence window that clears the relevance floor, never the page. None means "unknown", no source.
                const { answers: picks, missing } = selectTopicAnswers({ question: asked, clauses: candidates });
                missingTopics = missing;
                clauseHits = picks.map(picked => ({ ...picked.clause, window: picked.text, excluded: picked.excluded, blockIndex: picked.blockIndex }));
                searchedClauses = contentTerms(asked).length > 0;
              }
              mode = 'keyword';
            }

            // ADR 0039 D9: the own documents and facts did not answer; the insurer's wording for the linked plan may. Owner only, never the planner or rules
            // (procedure questions are excluded here and insurer facts are filtered out of them above). Looked up even when an own clause or passage was found:
            // a weak own hit (a schedule row that only names the topic) must not hide the wording that answers it (G5). The lines are the model's extra
            // passages in the SAME call (one call per turn), labelled as the insurer's text; with no model they answer only when nothing of the person's own does.
            let insurerLines = [];
            const insurerSearched = Boolean(insurerWording) && mayReadFacts && !answersTopic && !awaitingPlan && holdingLines.length === 0 && intent !== 'procedure_planning'
              && (contentTerms(asked).length > 0 || generalExclusion) && context.holdingIds.length > 0;
            if (insurerSearched) {
              insurerLines = await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: generalExclusion ? 'excluded' : asked, limit: 3 });
            }

            emit('meta', { thread_id: thread.id, intent: CHAT_INTENTS.includes(intent) ? intent : 'unknown', retrieval_mode: mode, facts_available: context.facts.length, open_conflicts: context.conflicts.length });

            const deterministicBase = buildDeterministicAnswer({ intent, factKeys, primaryKeys, facts: relevant, conflictKeys, plan, clauses: clauseHits, searchedClauses, awaitingPlan, missingTopics, holdingLines, generalWaiting, insurerSearched, topicPhrase: topicPhrase(asked) });
            // The own answer, or (nothing of the person's own answers) the insurer's wording as whole sentences.
            const ownEmpty = clauseHits.length === 0 && passages.length === 0;
            const insurerDeterministic = { ...deterministicBase, text: insurerPassageAnswer(insurerLines), usedFacts: [] };
            // No current chat grant for any ready provider (purpose + recipient + scope) means no model call: the deterministic answer stands (audit F1).
            // Nothing in the wording or the facts speaks to a coverage question: no model call, the fixed unknown answer stands.
            const nothingRelevant = searchedClauses && clauseHits.length === 0 && passages.length === 0 && insurerLines.length === 0 && !answersTopic;
            // Without vector passages (no embedding provider or grant), the clause the keyword path picked is the model's wording passage, so a
            // model answer rests on the same printed text the deterministic answer would cite (and is gated like any passage).
            const ownPassages = passages.length > 0 ? passages : clauseHits.map(clause => ({
              id: clause.id, text: clause.window, scope: 'own_pdf', sourceDocumentId: clause.documentId, unredacted: true,
              sourceRef: `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`,
            }));
            // ADR 0039 addendum: the insurer's lines (public product text, still gated) join the own passages in the same call.
            const insurerPassages = insurerLines.map(item => ({
              id: `insurer:${createHash('sha256').update(`${item.chunkId}|${item.line}`).digest('hex').slice(0, 32)}`, text: item.line, scope: 'ida_wording', unredacted: true, line: item,
            }));
            const modelPassages = [...ownPassages, ...insurerPassages];
            // On the insurer-only path the model gets the insurer lines alone: no own fact, so code's framing (the insurer's wording, not your documents) stays true.
            const insurerOnly = ownPassages.length === 0 && insurerPassages.length > 0;
            const model = !nothingRelevant && !generalWaiting && holdingLines.length === 0 && (context.facts.length > 0 || modelPassages.length > 0)
              ? await modelAnswer({ householdId, adultId: principal.adultId, message: asked, history, context, relevant: insurerOnly ? [] : relevant, plan: insurerOnly ? null : plan, passages: modelPassages, startedAt, signal, deadlineAt: state.deadlineAt }) : null;

            // One variable decides which side shows: the text, the sources and the guard's evidence all read it (a text on one side and evidence on the other would
            // be checked against the wrong wording).
            let showInsurerDeterministic = insurerLines.length > 0 && ownEmpty;
            let text = showInsurerDeterministic ? insurerDeterministic.text : deterministicBase.text;
            let answerSource = 'deterministic';
            let usedFacts = showInsurerDeterministic ? [] : deterministicBase.usedFacts;
            let usedChunks = [];
            let assistantMeta = {};
            // A model answer that rests on nothing it was given is not served. On the insurer-only path it must cite an insurer line and must not call that text
            // the household's own; with an own passage in the call it must cite something.
            const citesInsurer = model && !model.failed && insurerPassages.some(item => model.usedChunks.includes(item.id));
            const citesOwn = model && !model.failed && (model.usedFacts.length > 0 || ownPassages.some(item => model.usedChunks.includes(item.id)));
            const modelRestsOnNothing = model && !model.failed && insurerPassages.length > 0
              && ((!citesInsurer && !citesOwn) || (citesInsurer && !citesOwn && OWN_DOCUMENT_CLAIM.test(model.text)));
            if (model && !model.failed && !modelRestsOnNothing) {
              text = model.text; answerSource = 'model'; usedFacts = model.usedFacts; usedChunks = model.usedChunks; showInsurerDeterministic = false;
              // Code frames an answer that rests on the insurer's wording; the model never calls it the household's document.
              if (citesInsurer) text = insurerModelAnswer(text, { withOwn: citesOwn });
              assistantMeta = { ...model.meta, redactedPromptHash: model.redactedPromptHash };
            } else if (model?.failed) assistantMeta = { modelStatus: model.failed };
            // A paid call still ran: its usage and cost are kept on the stored turn.
            else if (modelRestsOnNothing) assistantMeta = { ...model.meta, redactedPromptHash: model.redactedPromptHash, modelStatus: 'no_citation' };
            // G5: the model was asked (with the insurer's lines beside the person's own passages) and gave no answer the code accepts; the insurer's lines answer in code
            // instead of a weak own schedule row. A turn that never asked a model keeps the own deterministic answer.
            if (answerSource === 'deterministic' && insurerLines.length > 0 && !showInsurerDeterministic && model && (model.failed || modelRestsOnNothing)) {
              showInsurerDeterministic = true; text = insurerDeterministic.text; usedFacts = [];
            }
            const shownOwnClauses = answerSource === 'deterministic' && !showInsurerDeterministic ? clauseHits : [];

            const citedPassages = modelPassages.filter(item => usedChunks.includes(item.id) && item.scope !== 'ida_wording');
            // Insurer lines shown as sources: every line for the deterministic answer, only the cited ones for a model answer.
            const shownInsurer = answerSource === 'model' ? insurerPassages.filter(item => usedChunks.includes(item.id)).map(item => item.line) : showInsurerDeterministic ? insurerLines.slice(0, 2) : [];
            let sources = await wordingSources({ householdId, passageList: answerSource === 'model' ? citedPassages : [], clauseList: shownOwnClauses });
            // Code owns the status: an answer that rests on no fact, chunk or computed check is "unknown".
            // The insurer's wording is its own kind of source (never kind "wording", which the beta reads as a page of the household's own documents).
            for (const item of shownInsurer) sources.push({ kind: 'insurer_wording', tier: 'insurer_wording', label: INSURER_UNCHECKED_LABEL, page: item.page, quote: quoteFrom(item.line), ref: `insurer:${createHash('sha256').update(item.chunkId).digest('hex').slice(0, 32)}` });
            let status = usedFacts.length > 0 || usedChunks.length > 0 || sources.length > 0 || (plan?.checks.length ?? 0) > 0 ? 'evidence_found' : 'unknown';
            const factIds = [...new Set(usedFacts.map(fact => fact.sourceIds[0]))];
            // Own-document readings the answer rests on, with their verbatim quote, document and page (status stays extracted_unverified).
            for (const fact of usedFacts) {
              const place = context.places.get(fact.sourceIds[0]);
              if (place?.documentId) sources.push({ kind: 'fact', fact_id: fact.sourceIds[0], fact_key: fact.factKey, status: fact.status, document_id: place.documentId, page: place.page, quote: place.quote });
            }

            // answer-card/v1 (#138): the card is built from the evidence above and released only through the guard, BEFORE anything is
            // stored or streamed. A dropped card replaces the text, status and sources everywhere (fail closed); check ids are logged.
            const pageOf = new Map(sources.filter(item => item.kind === 'wording').map(item => [`${item.document_id}|${item.ref}`, item.page]));
            const wordingEvidence = answerSource === 'model'
              ? citedPassages.filter(item => item.sourceDocumentId).map(item => ({ documentId: item.sourceDocumentId, page: pageOf.get(`${item.sourceDocumentId}|${item.sourceRef}`) ?? null, ref: item.sourceRef, text: item.text, tier: item.scope }))
              : shownOwnClauses.map(clause => ({ documentId: clause.documentId, page: clause.page, ref: `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`, text: clause.window, tier: 'own_pdf' }));
            // Tier ida_wording (the card contract's insurer tier): an unknown tier would fall back to own_pdf and mislabel insurer text as the household's.
            for (const item of shownInsurer) wordingEvidence.push({ documentId: `insurer:${item.versionId}`, page: item.page, ref: item.chunkId, text: item.line, tier: 'ida_wording' });
            // Computed checks (procedure planning) are code, not wording: their detail counts as evidence of the facts they read.
            const checkDetail = new Map();
            for (const check of plan?.checks ?? []) for (const id of check.factIds ?? []) checkDetail.set(id, [checkDetail.get(id), check.detail].filter(Boolean).join(' '));
            const evidenceFacts = [...usedFacts, ...context.facts.filter(fact => checkDetail.has(fact.sourceIds[0]) && !usedFacts.includes(fact))];
            const factEvidence = evidenceFacts.map(fact => {
              const place = context.places.get(fact.sourceIds[0]);
              const valueText = [formatFactValue(fact.entry.type, fact.value), checkDetail.get(fact.sourceIds[0])].filter(Boolean).join(' ');
              return { factId: fact.sourceIds[0], factKey: fact.factKey, status: fact.status, tier: fact.sourceTier, page: place?.page ?? null, quote: place?.quote ?? '', valueText };
            });
            const guarded = guardTurnAnswer({ status, text, wording: wordingEvidence, facts: factEvidence });
            if (!guarded.released) {
              text = guarded.card.answer; status = 'unknown'; sources = []; usedFacts = [];
              try { onEvent?.({ event: 'chat_answer_dropped', checks: guarded.failedChecks }); } catch { /* logging never breaks a turn */ }
            }
            // A turn past its deadline (or whose client was told it timed out) is never stored: no partial answer, a retry is a clean turn.
            if (signal.aborted) throw coded('CHAT_TURN_TIMEOUT', 'The turn took too long.', 504);
            state.committing = true;
            const stored = await chatRepository.appendExchange({
              householdId, threadId,
              user: { text: message, inputKind, audioDocumentId },
              assistant: {
                text, intent, answerSource, provider: assistantMeta.provider ?? null, model: assistantMeta.model ?? null, redactedPromptHash: assistantMeta.redactedPromptHash ?? null,
                tokensIn: assistantMeta.tokensIn ?? 0, tokensOut: assistantMeta.tokensOut ?? 0,
                costPaise: assistantMeta.costUsd ? Math.ceil(assistantMeta.costUsd * (Number(env.COST_PAISE_PER_USD) > 0 ? Number(env.COST_PAISE_PER_USD) : 9000)) : 0,
                latencyMs: Date.now() - startedAt,
              },
              consent: answerSource === 'model' ? { grantId: model.grantId, adultId: principal.adultId, provider: assistantMeta.provider } : null,
              trace: { mode, holdingIds: context.holdingIds, factIds, chunkIds: [...new Set([...passages.map(item => item.id), ...(model ? insurerPassages.map(item => item.id) : [])])], conflictIds: context.conflicts.map(item => item.id) },
            });

            for (let at = 0; at < text.length; at += DELTA_CHARS) emit('delta', { text: text.slice(at, at + DELTA_CHARS) });
            emit('answer', {
              turn_id: stored.assistantTurnId, status, intent, answer: text, answer_source: answerSource,
              ...(assistantMeta.modelStatus ? { model_status: assistantMeta.modelStatus } : {}),
              facts_used: usedFacts.map(factView),
              sources,
              card: guarded.card,
              computed: plan ? { version: plan.version, checks: plan.checks.map(check => ({ id: check.id, status: check.status, detail: check.detail, fact_ids: check.factIds })), summary: plan.summary, missing_inputs: plan.missingInputs } : null,
              open_conflicts: context.conflicts.filter(item => byKey.has(item.factKey)).map(item => ({ conflict_id: item.id, fact_key: item.factKey, holding_id: item.holdingId })),
              audio_retained: audioDocumentId !== null, created_at: clock().toISOString(),
            });
            emit('done', {});
            // Counts for product analytics (ADR 0033). The route reads this; it is never sent to the client.
            return Object.freeze({
              householdId, intent: CHAT_INTENTS.includes(intent) ? intent : 'unknown', provider: ANALYTICS_PROVIDERS.includes(assistantMeta.provider) ? assistantMeta.provider : 'none',
              tokens: (assistantMeta.tokensIn ?? 0) + (assistantMeta.tokensOut ?? 0), ms: Date.now() - startedAt, factsUsed: usedFacts.length,
            });
          } catch (error) {
            const failure = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.code) ? error.code : 'CHAT_TURN_FAILED';
            // One coded operational line (fixed shape, never the message or the error text), so a failed turn can be found in the logs.
            try { onEvent?.({ event: 'chat_turn_failed', code: failure, errorName: typeof error?.name === 'string' ? error.name.slice(0, 40) : null, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
            emit('error', { code: failure });
            return null;
          }
        },
      };
    },
  });
}
