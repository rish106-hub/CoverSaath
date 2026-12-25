import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { CHAT_NPS_REQUEST_KEYS, CHAT_FEEDBACK_REASONS, CHAT_FEEDBACK_REASONS_MAX, CHAT_FEEDBACK_REQUEST_KEYS, CHAT_FEEDBACK_VALUES, CHAT_INPUT_KINDS, CHAT_STAGE_IDS, CHAT_TURN_DEADLINE, CHAT_PROCEDURE_KEYS, CHAT_THREAD_REQUEST_KEYS, CHAT_TURN_REQUEST_KEYS, CHAT_V1_MESSAGE_MAX } from '../../contracts/chat.js';
import { ANSWER_CARD_VERDICTS, ANSWER_CARD_VERDICT_LEADS } from '../../contracts/answer-card.js';
import { turnOutcome } from './chat-turn-outcome.js';
import { createSharedWindowLimiter } from './shared-window-limiter.js';
import { ANALYTICS_EVENTS } from '../../contracts/analytics-events.js';
import { CHAT_INTENTS, CHAT_SCHEMA_FIELDS, CHAT_CLARIFY_CONTEXT_HINT_MAX, CHAT_CLARIFY_CONTEXT_HINTS_MAX, CHAT_CLARIFY_TASK } from '../../features/ai-analysis/gateway-contract.js';
import { createChatTokenScope, gateText, gateTextForHousehold, hasUnreadHoldings, hasUnresolvedPlaceholder, sealModelInput } from '../../features/ai-analysis/privacy-evidence-gate.js';
import { NOT_FOUND_TEXT, PROVIDER_UNAVAILABLE_TEXT, buildDeterministicAnswer, topicName } from '../../features/insurance-rules/chat-answer.js';
import { stripIdentifiers } from '../../features/insurance-rules/identifier-strip.js';
import { foldIndicDigits } from '../../features/insurance-rules/indic-digits.js';
import { resolveMembers } from '../../features/household-reasoning/index.js';
import { asksAboutCover, buildMemberAnswer, classifyMemberQuestion, labelOfRelation, scrubMemberPlaceholders, buildPrintedMembersAnswer } from './member-answer.js';
import { scopedFactAnswer, scopedFactAsk } from './scoped-fact-answer.js';
import { mapPrintedRelation } from '../../features/policy-members/relation-map.js';
import { expandLay } from '../../features/insurance-rules/insurance-synonyms.js';
import { askTermsOf, clearsRelevanceFloor, contentTerms, expandQuery, residualTerms, selectClauseAnswer, selectTopicAnswers, exclusionWindows, isExclusionText, topicPhrase } from '../../features/insurance-rules/clause-answer.js';
import { MEDICAL_ADVICE_ANSWER, PRODUCT_ADVICE_ANSWER, SCOPE_SENTENCE, historyAnswer, isHistoryQuestion, needsRouter, readRoute, scopeDecline } from '../../features/insurance-rules/chat-router.js';
import { BUNDLE_UNKNOWN_REASON, BUNDLE_UNKNOWN_REASON_VERDICT, sameCodeTopic } from '../../features/insurance-rules/bundle-fallback.js';
import { CLAIM_DECISION_ANSWER, CLAIM_PROCESS_KEYS, PERSONAL_DATA_ANSWER, TOPIC_RULES, classifyChatMessage, isCaseQuestion, treatmentWordsIn, isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion, NOMINATION_TITLE, NOMINEE_ANSWER, nomineeWordingAnswer, REGISTRY_ID_ANSWER, schedulePointerAnswer } from '../../features/insurance-rules/chat-intent.js';
import { pageRefFor, styleAnswer, unquoteNumbers } from '../../features/insurance-rules/chat-answer-style.js';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { formatFactValue } from '../../features/insurance-rules/fact-format.js';
import { INSURER_REVIEWED_LABEL, INSURER_UNCHECKED_LABEL, factSourceName, modelSlotSuffix } from '../../features/insurance-rules/fact-source-label.js';
import { isReviewedTermSourceId, overlayReviewedTerms } from '../../features/insurance-rules/reviewed-overlay.js';
import { planProcedure, procedureInputFacts } from '../../features/insurance-rules/procedure-planning.js';
import { buildTurnCardDraft, guardTurnAnswer, quoteFrom } from './chat-answer-card.js';
import { resolveEvidenceSpans } from './evidence-span.js';
import { CLASH_TAIL, IDENTITY_LINE_SHAPE, memoryIntent, selectMemoryLines } from '../../features/household-memory/index.js';
import { planTagSuffix, planTagsFor, slotHoldingIds } from '../../features/insurance-rules/plan-tag.js';
import { heldCompareNames, heldCompareText, mayNameComparedInsurer, namedHolding, unheldComparedInsurers } from '../../features/insurance-rules/named-holding.js';
import { strictMemoryIntent } from '../../features/household-memory/select.js';
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';
import { matchQuestion } from '../../features/question-bank/index.js';
import { RELATION_LABELS } from '../../contracts/holding-setup.js';
import { buildClarifications, classifyCaseKind } from '../../features/insurance-rules/case-checklist.js';
import { ANSWER_CARD_LIMIT_VERDICT, ANSWER_CARD_LIMITS, ASK_FOLLOWUP_LABEL, SHOW_CONTACT_LABELS, isValidClarifications } from '../../contracts/answer-card.js';
import { displayQuote, quoteAround } from '../../features/insurance-rules/quote-window.js';
import { polarityLine } from '../../features/insurance-rules/yes-no-polarity.js';
import { clauseVerdict } from '../../features/insurance-rules/clause-verdict.js';
import { scheduleNotCoveredRow } from '../../features/insurance-rules/schedule-row-verdict.js';
import { applySide, oneSidedApply } from '../../features/insurance-rules/apply-sides.js';
import { quoteHoldsValue } from '../../features/insurance-rules/quote-holds-value.js';
import { isClaimShaped, isLimitYesNoQuestion, isPerPolicyCoverQuestion, isVerdictQuestion } from '../../features/insurance-rules/verdict-question.js';
import { BOOL_VERDICT_KEYS, factVerdict, specifiedWaitVerdict } from '../../features/insurance-rules/fact-verdict.js';
import { BOOL_COVER_STEMS, boolCellReading } from '../../features/insurance-rules/bool-cell.js';
import { gateFirmRule, messageNegatedForLead, personNamed, resolvedMemberIds } from './member-scope.js';
import { GUARD_PATTERNS } from '../../features/policy-record/product-read/anchor-check.js';
import { ADDRESS_WORDS, AMOUNT_WORDS, ASK_CUES, FILLER_WORDS, MULTI_MEMBER_WORDS, NEGATION_WORDS, RELATION_WORDS, RULE_NAMES, TOPIC_PHRASES, WHICH_POLICY_TOPICS, WHICH_POLICY_TYPOS } from '../../features/policy-record/question-form.js';
import { COVERAGE_ASK, storyFocus } from '../../features/insurance-rules/story-focus.js';
import { applySpellingFixes, typoSuspects } from '../../features/insurance-rules/typo-suspect.js';
import { chronicConditionIdsIn, withPedFocus } from '../../features/insurance-rules/ped-unknown.js';
import { PED_BLOCK_HEADING, buildPedContext } from './ped-context.js';
import { ADMISSION_LEAD, INPATIENT_LINE, INPATIENT_QUERY, admissionIllnessWords, isAdmissionCoverageAsk } from '../../features/insurance-rules/admission-focus.js';
import { askedListedCondition, listedConditionWait, listedWaitLead, printedListedWaitRow } from '../../features/insurance-rules/listed-wait.js';
import { PED_NO_LEAD_MIN_DAYS, pedNoLeadBlocked } from '../../features/insurance-rules/ped-lead.js';
import { copayEntryAge, isLimitAsk, limitCapYes, limitDependsReason, roomRentNoLimit, voluntaryCopayNo } from '../../features/insurance-rules/limit-depends.js';
import { OVER_CAP_FACT_KEYS, OVER_CAP_RANKED_TERMS, isOverCapQuestion } from '../../features/insurance-rules/over-cap.js';
import { memoryEnabled, resolvedConfirmedFacts } from './memory-service.js';
import { insurerFactPlaces } from './fss-reference-facts.js';
import { isValidContact, pickInsurerContact } from '../../features/chat-answer-guard/insurer-contact.js';
import { containsContactValue, containsIdentifier, guardAnswerCard } from '../../features/chat-answer-guard/index.js';
import { ADVICE_PHRASES, OUTCOME_PROMISE_PHRASES, firstMatch } from '../../features/chat-answer-guard/banned-phrases.js';
import { DEPENDS_CARD_VERDICTS, dependsHoldingId, dependsReasonLine, readDependsContact } from '../../features/chat-answer-guard/depends-contact.js';
import { OWN_DOCUMENT_CLAIM } from '../../features/chat-answer-guard/own-document-claim.js';
import { selectDigestLines } from './digest-retrieval.js';
import { PROVIDER_ERROR_CLASSES, PROVIDER_ERROR_CODES } from '../../features/ai-analysis/provider-error-class.js';
import { isClaimRouteQuestion } from '../../features/insurance-rules/claim-route-question.js';
import { buildClaimRouteScenario, TREATMENT_CATEGORY } from '../../features/insurance-rules/claim-route-inputs.js';
import { buildClaimRouteCard, buildNeedsAnswersCard, buildSingleCoverCard } from '../../features/insurance-rules/claim-route-card.js';
import { routeClaim } from '../../features/insurance-rules/claim-route.js';
import { beginRecordShadow, finishRecordShadow } from './chat-record-path.js';
import { beginCardShadow, finishCardShadow } from './chat-card-shadow.js';
import { runBundleShadow } from './chat-bundle-shadow.js';
import { answerFromBundle } from './chat-bundle-answer.js';
import { CLAIM_HISTORY_ANSWER, GENERAL_DECLINE_TEXT, generalDecline } from '../../features/insurance-rules/general-decline.js';

// Chat v1 (complete.md 3.3): threads, and turns streamed as SSE. Off unless MEMORY_ENABLED is exactly "true".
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
// #701: provider error classes that mean the provider is down. http_4xx, schema, aborted and unknown are not "provider down" and keep today's answer.
export const PROVIDER_DOWN_CLASSES = Object.freeze(['http_408', 'http_429', 'http_5xx', 'timeout', 'network']);
const MAX_FACTS_TO_MODEL = 25;
const VECTOR_K = 5;
const KEYWORD_K = 3;
const MAX_CASE_DOCUMENTS = 20;
const MAX_HOLDINGS = 20;
const DELTA_CHARS = 48;
const FEEDBACK_PER_MINUTE = 30;
const NPS_PER_MINUTE = 10;

const coded = (code, message, statusCode) => Object.assign(new Error(message), { code, statusCode });
const invalid = message => coded('CHAT_REQUEST_INVALID', message, 400);
const boundedMs = (raw, { min, max, fallback }) => { const n = Number(raw); return Number.isInteger(n) && n >= min && n <= max ? n : fallback; };
// Chat sync point: how long a wording question waits for the insurer pack to land (CHAT_WORDING_WAIT_MS, bounded), how often it
// re-checks, and how much of the turn deadline it always leaves for the model call and the guard.
const WORDING_WAIT = Object.freeze({ min: 0, max: 60000, fallback: 12000 });
const WORDING_POLL_MS = 500;
// Insurer lines for the model: a safety cap on the count, and a character budget (4 x the 600-character line maximum, about 600 tokens) that is the
// real limit. Ranked lines need a score above CHAT_INSURER_MIN_SCORE (default 0: at least one shared query term). The old floor of 4 was fitted on
// one plan's pack and hid right answers that scored 2 to 3.6 (V08 replay 2026-11-25).
// WHY / TODO (many linked policies): the budget and the cap are shared across all holdings, and ranked scores come from a per-pack IDF table, so a
// score on one pack is not comparable with a score on another. Before several policies are linked, give each holding a share of the budget
// (floor(budget / holdings), at least one line per holding that has any score > 0) and normalise scores per pack (rank percentile or a shared IDF over
// the household's packs). Source labels already name the policy (planTagsFor, #263); a sentence printed in several packs is kept once and its label
// names every holder (alsoHoldingIds in insurer-wording-service.js). Own-document passages and insurer packs stay separate tiers.
const INSURER_MODEL_LINES = Object.freeze({ min: 1, max: 24, fallback: 24 });
const INSURER_MODEL_CHARS = Object.freeze({ min: 600, max: 6000, fallback: 2400 });
const INSURER_MIN_SCORE = Object.freeze({ min: 0, max: 50, fallback: 0 });
// Ranked lines fetched for the model selection: the budget and cap still decide what is sent; the larger pool only lets the best floor-clearing line
// be found past rank 24 (T9).
const INSURER_RANKED_POOL = 60;
export const insurerBudgetFromEnv = env => ({
  modelCap: boundedMs(env.CHAT_INSURER_LINES, INSURER_MODEL_LINES),
  charBudget: boundedMs(env.CHAT_INSURER_CHARS, INSURER_MODEL_CHARS),
  minScore: boundedMs(env.CHAT_INSURER_MIN_SCORE, INSURER_MIN_SCORE),
});
/**
 * The insurer lines a model call receives: floor lines first (they count against the character budget), then ranked lines in score order with
 * score above minScore, deduplicated on chunkId|line, while the total stays within charBudget. The first ranked line is always taken, so a long best
 * line is never starved out. The total is capped at modelCap lines, but never below the floor lines. The best ranked line that clears the floor on
 * the widened query is always included (T9). Pure.
 */
export function selectInsurerModelLines({ floorLines, ranked, modelCap, charBudget, minScore }) {
  const lineKey = item => `${item.chunkId}|${item.line}`;
  const taken = new Set(floorLines.map(lineKey));
  let usedChars = floorLines.reduce((sum, item) => sum + item.line.length, 0);
  const rankedTaken = [];
  for (const item of ranked) {
    if (!(item.score > minScore) || taken.has(lineKey(item))) continue;
    if (rankedTaken.length > 0 && usedChars + item.line.length > charBudget) break;
    taken.add(lineKey(item));
    rankedTaken.push(item);
    usedChars += item.line.length;
  }
  // T9: the best match is always sent. The count cap is applied first (same result as the slice below). Then the highest-scoring ranked line that
  // clears the relevance floor on the widened query (item.floor) is added when the budget or the cap cut it, replacing the lowest ranked line if the
  // cap is full. It may take the total past charBudget by one line (<= 600 chars).
  rankedTaken.length = Math.min(rankedTaken.length, Math.max(modelCap - floorLines.length, 0));
  const sentKeys = new Set([...floorLines, ...rankedTaken].map(lineKey));
  const best = ranked.find(item => item.floor === true && item.score > minScore);
  if (best && !sentKeys.has(lineKey(best)) && floorLines.length < modelCap) {
    rankedTaken.length = Math.min(rankedTaken.length, modelCap - floorLines.length - 1);
    rankedTaken.push(best);
  }
  return [...floorLines, ...rankedTaken].slice(0, Math.max(modelCap, floorLines.length));
}
/**
 * R29-2: a wait-list row that prints the question's row topic (linesFor sets waitRow to that word, with the row's wait lead-in) is sent when no sent
 * line prints that word: short same-topic lines that fill the budget first must not push out the row that ties the condition to its wait. It never raises the limits:
 * room is made by dropping the lowest ranked sent lines that are not kept lines (floor and admission lines), not the T9 best line and not the lead;
 * the lead (when not already sent) and the row are added at the end. If they still do not fit within modelCap lines and charBudget characters,
 * nothing changes. Pure.
 */
export function keepWaitRow({ lines, ranked, keep = [], modelCap, charBudget, minScore }) {
  const lineKey = item => `${item.chunkId}|${item.line}`;
  const best = ranked.find(item => typeof item.waitRow === 'string' && item.score > minScore);
  // Only a gap is filled: when any sent line already prints the row topic, nothing changes.
  if (!best || keep.length >= modelCap || lines.some(item => contentTerms(item.line).includes(best.waitRow))) return lines;
  const sentKeys = new Set(lines.map(lineKey));
  // #623 review: the row itself is already sent (its terms carry an alias the sent-line check above does not see), so there is no gap.
  if (sentKeys.has(lineKey(best))) return lines;
  const lead = best.lead ? (ranked.find(item => lineKey(item) === lineKey(best.lead)) ?? best.lead) : null;
  const adds = [...(lead && !sentKeys.has(lineKey(lead)) ? [lead] : []), best];
  const t9 = ranked.find(item => item.floor === true && item.score > minScore);
  const fixed = new Set([...keep, ...(t9 ? [t9] : []), ...(lead ? [lead] : [])].map(lineKey));
  const rankOf = new Map(ranked.map((item, index) => [lineKey(item), index]));
  const droppable = lines.filter(item => !fixed.has(lineKey(item)) && rankOf.has(lineKey(item))).sort((a, b) => rankOf.get(lineKey(b)) - rankOf.get(lineKey(a)));
  const addChars = adds.reduce((sum, item) => sum + item.line.length, 0);
  let count = lines.length;
  let chars = lines.reduce((sum, item) => sum + item.line.length, 0);
  const dropped = new Set();
  for (const item of droppable) {
    if (count + adds.length <= modelCap && chars + addChars <= charBudget) break;
    dropped.add(lineKey(item));
    count -= 1;
    chars -= item.line.length;
  }
  if (count + adds.length > modelCap || chars + addChars > charBudget) return lines;
  return [...lines.filter(item => !dropped.has(lineKey(item))), ...adds];
}
/**
 * #679: the insurer lines a model call receives when a turn spans two or more holdings. Each holding is selected on its own lines only (its own
 * pack's scores, so per-pack IDF scores are never compared across packs), with floor(modelCap / holdings) lines and floor(charBudget / holdings)
 * characters; a holding with any ranked line scoring above minScore gets at least one line. Floor lines (the code answer's quotes) are never cut,
 * as in selectInsurerModelLines. Fewer than two holdings: exactly selectInsurerModelLines. Pure.
 */
export function selectInsurerModelLinesPerHolding({ holdingIds = [], floorLines, ranked, modelCap, charBudget, minScore }) {
  if (holdingIds.length < 2) return selectInsurerModelLines({ floorLines, ranked, modelCap, charBudget, minScore });
  const capShare = Math.floor(modelCap / holdingIds.length);
  const charShare = Math.floor(charBudget / holdingIds.length);
  const known = new Set(holdingIds);
  const selected = floorLines.filter(item => !known.has(item.holdingId));
  for (const holdingId of holdingIds) {
    const own = item => item.holdingId === holdingId;
    const rankedOwn = ranked.filter(own);
    const scored = rankedOwn.some(item => item.score > minScore);
    selected.push(...selectInsurerModelLines({ floorLines: floorLines.filter(own), ranked: rankedOwn, modelCap: Math.max(capShare, scored ? 1 : 0), charBudget: charShare, minScore }));
  }
  return selected;
}
/**
 * #679: the code answer when a turn spans two or more holdings (holdingTags: Map<holdingId, plan tag>, planTagsFor). Each holding is answered from
 * its own facts only (a fact with no holding counts for every holding), each line starts with the holding's plan tag, and a holding that lacks a
 * topic another holding answers says it has not read it: a fact of one policy never stands in for another. When no holding answers, the answer is
 * exactly buildDeterministicAnswer over all facts. FOR LEGAL REVIEW: user-facing wording. Pure.
 */
export function buildPerHoldingAnswer(args, holdingTags) {
  const factsOf = holdingId => args.facts.filter(fact => fact.holdingId == null || fact.holdingId === holdingId);
  const parts = [...holdingTags].map(([holdingId, tag]) => ({ tag, answer: buildDeterministicAnswer({ ...args, facts: factsOf(holdingId) }) }));
  if (!parts.some(part => part.answer.usedFacts.length > 0)) return buildDeterministicAnswer(args);
  const answeredKeys = new Set(parts.flatMap(part => part.answer.usedFacts.map(fact => fact.factKey)));
  const lines = [];
  const used = [];
  const shown = new Set();
  for (const { tag, answer } of parts) {
    const cited = new Set(answer.usedFacts.map(fact => fact.factKey));
    if (answer.usedFacts.length > 0 || answer.shownConflictKeys.length > 0) for (const line of answer.text.split('\n')) lines.push(`${tag}: ${line.replace(/^- /, '')}`);
    const notRead = [...new Set([...answeredKeys].filter(key => !cited.has(key) && !answer.shownConflictKeys.includes(key)).map(topicName))].filter(name => name !== 'this');
    if (notRead.length > 0) lines.push(`${tag}: I have not read ${notRead.join(' or ')} for this policy yet.`);
    for (const fact of answer.usedFacts) if (!used.includes(fact)) used.push(fact);
    for (const key of answer.shownConflictKeys) shown.add(key);
  }
  return Object.freeze({ text: lines.join('\n'), usedFacts: used, shownConflictKeys: [...shown], status: 'evidence_found' });
}
// #844 T5b: a start date or policy period with no holding never builds another policy's end date, so the per-holding verdict reads dates of its own holding only.
const PER_HOLDING_DATE_KEYS = new Set(['start_date', 'policy_period']);
const FIRM_VERDICTS = new Set(['covered', 'not_covered']);
// #844 T5b round 5: the one switch of the firm per-policy answers. false: a household with two or more policies gets no code Yes or No at all, and every question is answered by the
// per-policy facts, own clauses and printed quotes (composePerPolicyLines), which do not depend on any code below.
const PER_POLICY_FIRM_ANSWERS = false;
// FOR LEGAL REVIEW: user-facing wording. The reasons that turn a firm per-policy line into Depends.
export const ASK_BEYOND_FACT = 'This does not settle every part of your question.';
export const OWN_CLAUSE_DIFFERS = clause => `Your own document also says${clause.page ? ` (page ${clause.page})` : ''}: "${plainText(clause.window).slice(0, 300)}"`;
// Whether an own clause plainly gives the same answer as a firm verdict: it is the line the fact was read from, or it says the same with no limit or condition beside it.
const samePlainAnswer = (clause, verdict, quotes) => {
  const text = plainText(clause.window).toLowerCase();
  if (quotes.some(quote => quote !== '' && (text === quote || text.replace(/\.$/, '') === quote.replace(/\.$/, '')))) return true;
  const excluded = isExclusionText(text) || /:\s*(?:no|nil|not\b)/.test(text);
  if (/\b(?:only|unless|except|provided|subject|after|until|waiting|if|when|optional|opted|less)\b/.test(text)) return false;
  return verdict === 'not_covered' ? excluded : !excluded && /\b(?:covered|payable|available|included)\b/.test(text);
};
// FOR LEGAL REVIEW: user-facing wording.
export const NOT_LISTED_LINE = tag => `${tag}: The person you asked about is not listed on this policy.`;
export const PER_HOLDING_UNSETTLED_LINE = tag => `${tag}: ${ANSWER_CARD_VERDICT_LEADS.depends} I could not settle this from this policy's documents yet.`;
/**
 * #844 T5b: the code verdict of a yes/no question in a turn over two or more tagged holdings. A verdict-shaped question (isVerdictQuestion) takes
 * any topic factVerdict reads; a per-policy cover ask ("Which of my policies covers maternity?", perPolicyAsk) takes one boolean topic only.
 * factVerdict runs once per holding, on that holding's facts (a fact with no holding counts for every holding, except a date) and that holding's
 * conflicts only, so its clash, tier and scope gates hold per holding by construction. A per-policy Yes or No stays firm only when every fact it used
 * is that holding's own and has a page and a quote; otherwise that holding counts as undecided (its line says it could not be settled), so a reason
 * built on a fact of no holding or a fact with no printed place never appears on a policy line. Every line starts with its policy tag. The turn verdict is the
 * shared verdict only when every holding has a result and all agree, else Depends: code never picks a best policy. A holding with no result says it
 * has not read the topic (no topic fact) or that it could not settle it (a fact was held but undecided). Returns null when a per-policy cover ask
 * is not on one boolean topic or no holding has a result; the caller then gives no code verdict (never one call over both holdings' facts). FOR LEGAL REVIEW: user-facing wording. Pure.
 */
export function composePerHoldingVerdict({ holdingTags, question, topicGroups, facts = [], conflicts = [], places = new Map(), today = null, beyondFacts = false, memberHoldingIds, firmAllowed = true, perPolicyAsk = false, askLeftover = false, ownClauses = new Map(), notListed = new Set() } = {}) {
  if (!(holdingTags instanceof Map) || holdingTags.size < 1 || !Array.isArray(topicGroups) || topicGroups.length === 0) return null;
  if (perPolicyAsk && (topicGroups.length !== 1 || !(topicGroups[0].keys ?? []).some(key => BOOL_VERDICT_KEYS.includes(key)))) return null;
  const groupKeys = new Set(topicGroups.flatMap(group => group.keys ?? []));
  const shownAt = fact => {
    const spot = places.get(fact?.sourceIds?.[0]);
    return Number.isInteger(spot?.page) && spot.page >= 1 && typeof spot.quote === 'string' && spot.quote.trim().length > 0 ? spot : null;
  };
  const parts = [...holdingTags].map(([holdingId, tag]) => {
    const own = (Array.isArray(facts) ? facts : []).filter(fact => fact.holdingId === holdingId || (fact.holdingId == null && !PER_HOLDING_DATE_KEYS.has(fact.factKey)));
    const conflictKeys = new Set((Array.isArray(conflicts) ? conflicts : []).filter(item => item.holdingId === holdingId || item.holdingId == null).map(item => item.factKey));
    const result = factVerdict({ question, topicGroups, facts: own, conflictKeys, places, today, beyondFacts, memberHoldingIds, firmAllowed, perPolicyAsk });
    // WHY every used fact, not only firm ones: a Depends reason also states numbers and dates, and those must be this holding's own printed values.
    // A date in the reason (a wait's end) is counted from this holding's start date or policy period, which factsUsed does not always list, so every
    // such fact of the holding must be its own and placed too.
    const datesPlaced = !(result?.ruleResult?.values ?? []).some(value => value.kind === 'date')
      || own.filter(fact => PER_HOLDING_DATE_KEYS.has(fact.factKey)).every(fact => fact.holdingId === holdingId && shownAt(fact));
    const trusted = result !== null && datesPlaced && result.factsUsed.length > 0 && result.factsUsed.every(fact => fact.holdingId === holdingId && shownAt(fact));
    // R4: a firm line stands only when the ask holds nothing the fact does not prove and no own clause on the topic says anything else.
    const firm = trusted && FIRM_VERDICTS.has(result.ruleResult.verdict);
    const quotes = firm ? result.factsUsed.map(fact => plainText(shownAt(fact).quote).toLowerCase()) : [];
    const differs = firm ? (ownClauses.get(holdingId) ?? []).find(clause => !samePlainAnswer(clause, result.ruleResult.verdict, quotes)) ?? null : null;
    const beyond = firm && (differs ? OWN_CLAUSE_DIFFERS(differs) : askLeftover ? ASK_BEYOND_FACT : null);
    const ruleResult = trusted ? (beyond ? { ...result.ruleResult, verdict: 'depends' } : result.ruleResult) : null;
    return { holdingId, tag, result: trusted ? result : null, ruleResult, beyond, clause: differs, hasTopicFact: result !== null || own.some(fact => groupKeys.has(fact.factKey)) };
  });
  if (!parts.some(part => part.ruleResult)) return null;
  const notRead = tag => `${tag}: I have not read ${[...new Set([...groupKeys].map(topicName))].filter(name => name !== 'this').join(' or ') || 'this'} for this policy yet.`;
  const line = (part, firm) => (notListed.has(part.holdingId) ? NOT_LISTED_LINE(part.tag) : part.ruleResult
    ? `${part.tag}: ${ANSWER_CARD_VERDICT_LEADS[firm ? part.ruleResult.verdict : 'depends']} ${part.result.text}${part.beyond ? ` ${part.beyond}` : ''}`
    : part.hasTopicFact ? PER_HOLDING_UNSETTLED_LINE(part.tag) : notRead(part.tag));
  const first = parts[0].ruleResult?.verdict ?? null;
  const verdict = first !== null && parts.every(part => part.ruleResult?.verdict === first && !notListed.has(part.holdingId)) ? first : 'depends';
  const decided = parts.filter(part => part.ruleResult && !notListed.has(part.holdingId));
  const values = [];
  for (const value of decided.flatMap(part => part.ruleResult.values)) if (!values.some(item => JSON.stringify(item) === JSON.stringify(value))) values.push(value);
  const factsUsed = [];
  for (const fact of decided.flatMap(part => part.result.factsUsed)) if (!factsUsed.includes(fact)) factsUsed.push(fact);
  // The facts behind each firm per-policy line: the caller checks that the released card shows every one (guard C9 does not look inside a Depends card).
  const firmInputs = decided.filter(part => FIRM_VERDICTS.has(part.ruleResult.verdict))
    .flatMap(part => part.result.factsUsed.map(fact => ({ factId: fact.sourceIds[0], page: shownAt(fact).page, holdingId: part.holdingId })));
  return Object.freeze({
    perHolding: true,
    ruleResult: { ruleResultId: `fact_verdict:per_holding:${decided.map(part => part.ruleResult.ruleResultId.replace(/^fact_verdict:/, '')).join('+')}`, verdict, values, inputs: decided.flatMap(part => part.ruleResult.inputs) },
    text: parts.map(part => line(part, true)).join('\n'),
    dependsText: parts.map(part => line(part, false)).join('\n'),
    factsUsed,
    firmInputs,
    clauses: decided.map(part => part.clause).filter(Boolean),
  });
}
const WORDING_WAIT_RESERVE_MS = 12000;
// T3.8e (M2 run): the turn deadline is 25 s but one model call may run 30 s, so a slow call used to time the whole turn out while a code answer was
// ready. The router gets its own short budget, and an answer call must stop this long before the turn deadline so the code answer can still be served.
export const ROUTER_BUDGET_MS = 8000;
export const CLARIFY_BUDGET_MS = 6000;
// dep-contact: the insurer contact lookup of a Depends answer (holding, insurer, cached contacts) gets this long; past it the answer goes out without the card.
export const DEPENDS_CONTACT_BUDGET_MS = 1500;
export const MODEL_ANSWER_RESERVE_MS = 4000;
// The turn's context for a question that names one policy (#844): only that holding's facts, conflicts and documents. Items with no holding are
// household-wide and stay. `awaiting` is decided for the named holding alone: another policy still waiting for confirmation must not put the
// confirm-your-plan text on a question about this one.
export function narrowContext(context, holdingId, awaitingRows) {
  const ofHolding = item => item.holdingId === holdingId || item.holdingId == null;
  return { ...context, holdingIds: [holdingId], facts: context.facts.filter(ofHolding), conflicts: context.conflicts.filter(ofHolding), documents: context.documents.filter(ofHolding), awaiting: awaitingRows.some(row => row.id === holdingId) };
}

// #844 T5b: whether a text names one policy by its tag, as a whole name. WHY the longer tags are masked first: "Star Optima" holds the name "Optima",
// so prose about the first policy must not count as naming the second. Exported for its test. Pure.
export function namesPolicyTag(text, tag, tags) {
  if (typeof tag !== 'string' || tag === '') return false;
  let rest = String(text ?? '');
  for (const other of [...tags].filter(item => item !== tag && item.includes(tag)).sort((a, b) => b.length - a.length)) rest = rest.split(other).join(' ; ');
  return new RegExp(`(?<![\\p{L}\\p{N}])${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(rest);
}
const namesEveryPolicy = (text, holdingTags) => { const tags = [...holdingTags.values()]; return tags.every(tag => namesPolicyTag(text, tag, tags)); };
// #844 T5b round 5: the benefits a question can ask each policy about, by TOPIC_RULES rule name. names: the words that name the benefit in a question or a printed line;
// search: the words the wording and clause searches need. Room rent, ICU, co-payment and the waiting periods have their own readers and conflict rules.
const PRINTED_TOPICS = Object.freeze({
  ambulance: { names: /ambulance/i, search: 'ambulance' },
  day_care: { names: /day[\s-]*care/i, search: 'day care' },
  mental: { names: /mental|psychiatr|depression/i, search: 'mental psychiatric' },
  ayush: { names: /\bayush\b|ayurved|homo?eopath|\bunani\b|\bsiddha\b|naturopath/i, search: 'ayush ayurvedic ayurveda homeopathy homeopathic' },
  maternity: { names: /maternity|pregnan|child-?\s?birth|deliver(?:y|ies)\b|c-?\s?section|ca?esarean|new-?\s?born/i, search: 'maternity pregnancy childbirth delivery caesarean' },
  restoration: { names: /restor|recharge|reinstat|refill/i, search: 'restoration restore recharge reinstatement refill' },
  grace: { names: /\bgrace\b/i, search: 'grace' },
  free_look: { names: /free[\s-]*look|cooling[\s-]*off/i, search: 'free look' },
});
// The rules that name a benefit of their own: a line or a question that names one beside the asked benefit is not only about the asked one.
const OTHER_BENEFITS = ['room_rent', 'icu', 'pre_post', 'specific'];
const phrasePattern = phrases => [...new Set(phrases)].sort((a, b) => b.length - a.length)
  .map(phrase => phrase.split(/[\s-]+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s-]*')).join('|');
const wholePhrases = phrases => new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrasePattern(phrases)})(?![\\p{L}\\p{N}])`, 'giu');
const TYPO_WORDS = new Map(Object.entries(WHICH_POLICY_TYPOS).flatMap(([word, typos]) => typos.map(typo => [typo, word])));
const plainText = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const askText = text => plainText(text).toLowerCase().replace(/[\p{L}]+/gu, word => TYPO_WORDS.get(word) ?? word);
const RULES_IN = text => RULE_NAMES.filter((name, index) => PRINTED_TOPICS[name]?.names.test(text) || TOPIC_RULES[index].pattern.test(text));
const NAMED_TOPICS = wholePhrases(Object.keys(WHICH_POLICY_TOPICS));
const namesTopic = (topic, text) => (PRINTED_TOPICS[topic]?.names ?? TOPIC_RULES[RULE_NAMES.indexOf(topic)].pattern).test(plainText(text).toLowerCase());
// Whether a text names a benefit, treatment or illness (closed lists) that is none of the asked topics.
const namesOtherBenefit = (text, topics) => RULES_IN(text.toLowerCase()).some(name => !topics.includes(name) && (Object.hasOwn(PRINTED_TOPICS, name) || OTHER_BENEFITS.includes(name)))
  || (text.match(NAMED_TOPICS) ?? []).some(phrase => !topics.some(topic => namesTopic(topic, phrase)) && !RULES_IN(phrase.toLowerCase()).some(name => topics.includes(name)));
// The words of an ask that add nothing to "is this benefit covered, and how much": closed lists of the question form, plus the plain words of a per-policy ask.
const POLICY_SET = /(?<![\p{L}])(?:(?:all|both|each|every|dono|donon|two|2)\s+)?(?:of\s+)?(?:(?:my|the|our|meri|mere)\s+)?(?:(?:two|2|other|first|second|third|new|old)\s+)?(?:policies|policiyon|plans|policy [a-f]|policy|plan)(?![\p{L}])/gu;
const PLAIN_ASK_WORDS = new Set([...FILLER_WORDS, ...AMOUNT_WORDS, ...Object.values(ASK_CUES).flat().flatMap(phrase => phrase.split(' ')), ...Object.values(RELATION_WORDS).flat().flatMap(word => word.split(/[\s-]/)), ...MULTI_MEMBER_WORDS, ...ADDRESS_WORDS,
  'which', 'one', 'kaunsi', 'konsi', 'kis', 'compare', 'comparison', 'between', 'across', 'much', 'many', 'how', 'show', 'give', 'say', 'says', 'does', 'coverage', 'covering', 'claim', 'claims', 'paid', 'pay', 'pays', 'approved', 'mera', 'mujhe', 'wali', 'wala', 'aur', 'if', 'so', 'then', 'medical', 'i\'m', 'myself', 'mean', 'just', 'actually', 'din', 'dino', 'mahine', 'month', 'months', 'up', 'upto', 'tak']);
// Words that compare or pick: a policy's own line is still quoted beside them (no line compares or picks), but no firm Yes or No stands on them.
const COMPARING_WORDS = new Set(['higher', 'highest', 'lower', 'lowest', 'more', 'most', 'less', 'least', 'better', 'best', 'shorter', 'shortest', 'longer', 'longest', 'both', 'each', 'every', 'total', 'after', 'during', 'before', 'while', 'use', 'should']);
/**
 * #844 T5b round 5: the words of an ask that its topic, the policy names, the members, the amounts and the plain question words do not account for ("normal delivery"
 * leaves "normal"; "in full" leaves "full"). A firm per-policy Yes or No needs none left over; with one left over, only a line that holds it is quoted. A caesarean is a
 * narrower benefit than maternity, so its own words stay. names: the held policies' product and insurer names. Exported for its test. Pure.
 */
export function askRemainder(question, topics, names = []) {
  let text = ` ${askText(question).replace(/\[member:[^\]]*\](?:'s)?/g, ' ').replace(/[\u2018\u2019]/g, "'")} `;
  for (const name of names.map(value => plainText(value).toLowerCase()).filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(name).join(' ');
  // A held policy is also called by a part of its name ("in Morvane", "the Optima Secure policy"); a name word that is a benefit word stays.
  const nameWords = new Set(names.flatMap(value => plainText(value).toLowerCase().match(/[\p{L}]{4,}/gu) ?? []).filter(word => RULES_IN(word).length === 0 && word.match(NAMED_TOPICS) === null));
  text = text.replace(/[\p{L}]+/gu, word => (nameWords.has(word) ? ' ' : word));
  text = text.replace(/c-?\s?section|csection|ca?esarean/g, 'caesarean').replace(POLICY_SET, ' ');
  for (const topic of topics) {
    const phrases = (TOPIC_PHRASES[topic] ?? []).filter(phrase => !/section|esarean/.test(phrase));
    if (phrases.length > 0) text = text.replace(wholePhrases(phrases), ' ');
    if (topic === 'maternity') text = text.replace(/child-?\s?birth/g, ' ');
  }
  return [...new Set((text.match(/[\p{L}\p{M}\p{N}']+/gu) ?? []).map(word => word.replace(/^'+|'s$|'+$/g, '')).filter(word => word !== '' && !/^\d+$/.test(word) && !PLAIN_ASK_WORDS.has(word)))];
}
const BESIDE_TOPIC = 'for\\s+(?:(?:a|an|the|my)\\s+)?';
const ARTICLE = /^(?:a|an|the)$/;
// Words that ask or report, never a kind of benefit: "batao ambulance cover", "needs ambulance", "doctor said day care".
const REQUEST_WORD = /^(?:batao|bataiye|bata|please|check|tell|know|needs?|needed|wants?|chahiye|sa(?:id|ys?)|told|advis(?:ed|es)|suggest(?:ed|s))$/;
const PRONOUN = /^(?:i|we|you|they|he|she|it|his|her|their|its|your|our)$/;
/**
 * #844 T5b round 5: the left-over words of an ask that name a narrower benefit than its topic: a kind the closed lists name ("caesarean", "homeopathy"), the word right before the topic
 * ("normal delivery", "air ambulance"), or the word "for" ties to it ("ambulance for chest pain"). Any other left-over word ("dono", "batao", "not", "in full") narrows nothing.
 * Returns [{ word, name }], name being the benefit as asked. Exported for its test. Pure.
 */
export function narrowerBenefits(question, topics, names = []) {
  const text = askText(question).replace(/c-?\s?section|csection|ca?esarean/g, 'caesarean');
  const found = [];
  const rest = askRemainder(question, topics, names);
  for (const word of rest) {
    if (COMPARING_WORDS.has(word) || NEGATION_WORDS.includes(word) || PRONOUN.test(word) || REQUEST_WORD.test(word) || /n't$/.test(word) || found.some(item => item.word === word)) continue;
    const at = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const topic of topics) {
      const phrases = phrasePattern([...(TOPIC_PHRASES[topic] ?? [])]);
      const beforeTopic = new RegExp(`(?:([\\p{L}']+)\\s+)?(?<![\\p{L}])${at}[\\s-]+((?:(?!(?:and|or|aur|ya|a|an|the)\\s)[\\p{L}]+[\\s-]+)?(?:${phrases}))(?![\\p{L}])`, 'u').exec(text);
      const between = beforeTopic === null ? '' : beforeTopic[2].replace(new RegExp(`(?:${phrases})$`, 'u'), '').trim();
      // "water birth delivery": a second word counts only when it is a left-over word too ("zentiva cover maternity" is not a kind of maternity).
      const before = between === '' || rest.includes(between) && !REQUEST_WORD.test(between) ? beforeTopic : null;
      const tied = new RegExp(`(?<![\\p{L}])${at}\\s+(?:of|for)\\s+(?:(?:the|my|an|a)\\s+)?(?:${phrases})(?![\\p{L}])|(?:${phrases})((?:\\s+[\\p{L}]+){0,3}?)\\s+${BESIDE_TOPIC}${at}(?![\\p{L}])`, 'u').exec(text);
      if (word === 'caesarean') found.push({ word, name: 'c-section' });
      else if (namesTopic(topic, word)) found.push({ word, name: word });
      else if (before && (before[1] === undefined || ARTICLE.test(before[1]) || PLAIN_ASK_WORDS.has(before[1]) && !PRONOUN.test(before[1]))) found.push({ word, name: `${word} ${before[2]}` });
      else if (tied && (tied[1] ?? '').trim().split(/\s+/).every(part => part === '' || PLAIN_ASK_WORDS.has(part))) found.push({ word, name: word });
      else continue;
      break;
    }
  }
  return found;
}
/** The PRINTED_TOPICS a question asks about, or [] when it names another topic or treatment too (closed lists), or asks nothing about the policy. Exported for its test. Pure. */
export function printedTopicsAsked(question) {
  const text = askText(question);
  const topics = RULES_IN(text).filter(name => name !== 'exclusion');
  if (topics.length === 0 || topics.some(name => !Object.hasOwn(PRINTED_TOPICS, name)) || text.match(POLICY_CUE) === null && !COVERAGE_ASK.test(text)) return [];
  return namesOtherBenefit(text, topics) ? [] : topics;
}
const POLICY_CUE = wholePhrases([...Object.values(ASK_CUES).flat(), 'policy', 'policies', 'plan', 'plans', 'insurance', 'paid', 'pay']);
// The words that give a line a value. A line with none of them is a heading.
const LINE_VALUE = /\d|\b(?:covered|payable|paid|pays?|excluded|reimbursed|admissible|available|included|allowed|treated|limited|restricted|deleted|waived|applies|apply)\b|\bup\s*to\b/i;
const LINE_DEFINES = /^[^.:]{1,60}?\s(?:shall\s+|will\s+)?(?:means?|is\s+defined\s+as)\b/i;
const EXCLUSION_LIST = /^[^:]{0,60}\b(?:not\s+(?:covered|payable)|excluded|exclusions?)\b[^:]{0,30}:\s*(.+)$/i;
const EXCLUDED_SUBJECTS = /^([^.:]*(?:,|\band\b)[^.:]*?)\s+(?:is|are)\s+(?:excluded|not\s+(?:covered|payable))\b/i;
const LINE_CUT_OFF = /(?:[:,;–-]|\b(?:and|or|of|to|for|the|a|an|by|in|on|with|at|if|unless|except|provided|that|subject|is|are|be|upto))\s*$/i;
const LINE_LIMITS = /\b(?:not|no|only|unless|except|provided|subject|prior|after|within|waiting|co-?\s?pay\w*|deductible|exceed\w*|half|less|limited|restricted|most|maximum|optional|opted|if|where|when)\b/i;
/**
 * #844 T5b round 5: what a printed line is to a topic. 'quote': it names the benefit, says something about it and names no other benefit; the whole line is quoted, so a
 * condition in it is never lost. 'mentions': it names the benefit but gives no clear answer on its own (a heading, a definition, a cut line, another benefit's line, an add-on or
 * plan-variant line that does not say so itself, or a line without the narrower word that was asked: narrower). null: it does not name the benefit. Exported for its test. Pure.
 */
export function topicLineKind(topic, item, narrower = []) {
  const line = plainText(item?.line);
  if (!namesTopic(topic, line)) return null;
  const spelled = line.toLowerCase().replace(/c-?\s?section|csection|ca?esarean/g, 'caesarean');
  // An exclusion list ("Expenses not covered: dental treatment, ambulance", "Mental illness and dental treatment are excluded") answers for each benefit it names.
  const listed = EXCLUSION_LIST.exec(line) ?? EXCLUDED_SUBJECTS.exec(line);
  const inList = listed !== null && namesTopic(topic, listed[1]);
  const flagged = (item.addOn || item.conditional || item.variantPage) && !['waiver_line', 'buyback_line', 'variant_qualifier'].some(key => GUARD_PATTERNS[key].test(line)) && !/\b(?:optional|opted|add-?\s?on|rider|plan|variant|option)\b/i.test(line);
  const unclear = !inList && !LINE_VALUE.test(line) || LINE_DEFINES.test(line) || LINE_CUT_OFF.test(line) || flagged || !inList && namesOtherBenefit(line, [topic]) || topic === 'ambulance' && /\bair[\s-]*ambulance/i.test(line) && !narrower.includes('air')
    || firstMatch(OUTCOME_PROMISE_PHRASES, line) !== null || firstMatch(ADVICE_PHRASES, line) !== null || OWN_DOCUMENT_CLAIM.test(line)
    || narrower.length > 0 && !narrower.some(word => new RegExp(`(?<![\\p{L}])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u').test(spelled));
  return unclear ? 'mentions' : 'quote';
}
const NOW_ASK = /\b(?:now|today|immediately|right\s+away|straight\s+away|abhi|aaj|turant)\b/i;
const WAIT_LINE = /\bwait|\b(?:after|first|within)\b.{0,40}\b(?:months?|years?|days?)\b|\b(?:months?|years?|days?)\b.{0,40}\b(?:continuous|waiting)\b/i;
// How many lines of one policy's wording that hold a topic word are read, and how many are shown.
const PRINTED_LINES_READ = 60;
const PRINTED_LINES_SHOWN = 3;
// How many read lines of a policy the search for a short exclusion starts from.
const SHORT_LINE_ANCHORS = 6;
/** One policy's lines on one topic: at most three whole lines to quote, exclusions first, then limits, then cover (a cover line always keeps a place), and whether any line names the topic. Pure. */
export function pickTopicLines(topic, lines, narrower = []) {
  const kinds = lines.map(item => (Number.isInteger(item.page) && item.page > 0 ? topicLineKind(topic, item, narrower) : null));
  const own = lines.filter((item, index) => kinds[index] === 'quote');
  const rank = item => (item.excluded || isExclusionText(item.line) ? 0 : LINE_LIMITS.test(item.line) ? 1 : 2);
  const limits = [...own.filter(item => rank(item) === 0), ...own.filter(item => rank(item) === 1)];
  const cover = own.filter(item => rank(item) === 2);
  const shown = [...limits.slice(0, cover.length > 0 ? PRINTED_LINES_SHOWN - 1 : PRINTED_LINES_SHOWN), ...cover];
  return { quotes: shown.slice(0, PRINTED_LINES_SHOWN), mentioned: kinds.some(kind => kind !== null) };
}
// F8: the words a schedule label may put beside the benefit it prints; any other word ("Opted", "Air") makes it another cell.
const CELL_WORD = '(?:cover(?:age|ed)?|benefits?|expenses?|treatments?|procedures?|charges?|care|illness(?:es)?|health|limits?|per|hospitali[sz]ation)';
const CELL_EMPTY = /(?:^|[\s:|-])(?:nil|n\/?a|not\s+applicable|not\s+opted|optional|if\s+opted|to\s+be\s+confirmed)(?![\p{L}])/iu;
/**
 * #844 T5b round 5 (F8): whether a schedule fact is the policy's own printed cell for the asked benefit: of this policy, read from the person's document, in no open conflict, placed on a page, its value right after its
 * label, and not Nil, NA or optional. topic null: the benefit has no label list, so only the place, the label form and the value are checked. narrower: words the ask itself used.
 * A fact that fails is not printed. Exported for its test. Pure.
 */
export function isPrintedCell(fact, place, { holdingId, conflicted = new Set(), topic = null, narrower = [] } = {}) {
  if (typeof holdingId !== 'string' || fact?.holdingId !== holdingId || conflicted.has(fact.factKey) || fact.sourceTier !== 'own_pdf' || !Number.isInteger(place?.page) || place.page < 1) return false;
  const quote = plainText(place.quote).toLowerCase();
  if (quote === '' || CELL_EMPTY.test(quote)) return false;
  const type = getPolicyFactKey(fact.factKey)?.type;
  const holds = value => (typeof fact.value?.value === 'boolean' ? (!BOOL_COVER_STEMS[fact.factKey] || boolCellReading(fact.factKey, place.quote) === fact.value.value) && !value.includes('|') : fact.value?.unclear !== true && value !== '' && !value.includes('|') && quoteHoldsValue(type, fact.value, value));
  if (topic === null) {
    const cell = /^[^:|]{2,80}?(?:\s*[:|]\s*|\s+[–-]\s+)(.+)$/u.exec(quote);
    return cell !== null && holds(cell[1].trim());
  }
  const waits = fact.factKey.startsWith('waiting_') ? '|waiting|period|for' : '';
  const label = PRINTED_TOPICS[topic] ? PRINTED_TOPICS[topic].names : TOPIC_RULES[RULE_NAMES.indexOf(topic)].pattern;
  const kinds = narrower.map(word => (word === 'caesarean' ? 'c-?\\s?section|ca?esarean' : word)).join('|');
  const cell = new RegExp(`^(?:\\d+[.)]\\s*)?(?:(?:${CELL_WORD}${kinds ? `|${kinds}` : ''}${waits}|for)[\\s-]+)*(?:${label.source})\\p{L}*((?:[\\s-]+(?:${CELL_WORD}${waits}|day|days)(?![\\p{L}]))*)(?:\\s*[:|–-]\\s*|\\s+)(.+)$`, 'u').exec(quote);
  return cell !== null && holds(cell.at(-1).trim());
}
// F8: whether a clause of the policy's own document says something else than its schedule cell: the other answer on cover, another amount or another wait.
// A clause denies when it reads as an exclusion, prints "no", or puts a negation in front of a cover verb ("we do not pay for ..."); "not excluded" is a grant.
const COVER_VERB = '(?:cover(?:s|ed)?|pay(?:s|able)?|paid|available|included|admissible|reimbursed?)';
const NOT_EXCLUDED = /\b(?:not|never|no)\s+(?:an?\s+)?exclu\w+/g;
const DENIED_COVER = new RegExp(`(?:\\b(?:not|no|never|cannot|nor)|n't)\\s+(?:\\w+\\s+){0,2}?${COVER_VERB}\\b`);
const GRANTED_COVER = new RegExp(`\\b${COVER_VERB}\\b|:\\s*yes\\b`);
const contradictsCell = (fact, clause) => {
  const text = plainText(clause.window).toLowerCase().replace(NOT_EXCLUDED, 'covered');
  const excluded = isExclusionText(text) || DENIED_COVER.test(text) || /:\s*(?:no|nil)\b/.test(text);
  if (typeof fact.value?.value === 'boolean') return fact.value.value ? excluded : !excluded && GRANTED_COVER.test(text);
  if (excluded) return true;
  const type = getPolicyFactKey(fact.factKey)?.type;
  const speaks = Number.isInteger(fact.value?.amountMinor) ? /(?:\brs\.?|\binr|₹)\s*\d/ : Number.isInteger(fact.value?.days) ? /\d+\s*-?\s*(?:days?|months?|years?)\b/ : null;
  return speaks !== null && speaks.test(text) && !quoteHoldsValue(type, fact.value, text);
};
const TREATMENT_RULE = TOPIC_RULES[RULE_NAMES.indexOf('specific')].pattern;
/** F1: the treatments and conditions a text names, from the closed lists, without the benefits that have their own topic. Pure. */
const treatmentsIn = text => {
  const lower = plainText(text).toLowerCase();
  const named = (lower.match(NAMED_TOPICS) ?? []).filter(phrase => !RULES_IN(phrase).some(name => name !== 'specific'));
  const ruled = TREATMENT_RULE.exec(lower);
  return [...new Set([...named, ...(ruled && !named.some(phrase => phrase.includes(ruled[0])) ? [ruled[0]] : [])])];
};
/** F1: whether a printed line answers an ask about a treatment: the line opens with it, before its verb, and is a whole sentence that says something. Pure. */
const answersTreatment = (line, treatments) => {
  const text = plainText(line);
  const subject = text.toLowerCase().split(/\b(?:is|are|will|shall|has|have|means?|includes?)\b|:/)[0];
  return treatments.some(name => subject.includes(name)) && LINE_VALUE.test(text) && !LINE_DEFINES.test(text) && !LINE_CUT_OFF.test(text)
    && firstMatch(OUTCOME_PROMISE_PHRASES, text) === null && firstMatch(ADVICE_PHRASES, text) === null && !OWN_DOCUMENT_CLAIM.test(text);
};
// F4: "Should I call ...", "Can I sue ...": what the person asks to do is not a cover question unless its verb is a plain word of a cover ask ("Can I claim ...").
const ACTION_ASK = /\b(?:should|can|could|may|shall|must|do)\s+(?:i|we)\s+(?:also\s+|just\s+)?([\p{L}]+)/gu;
const asksToAct = question => [...askText(question).matchAll(ACTION_ASK)].some(([, verb]) => !PLAIN_ASK_WORDS.has(verb) && !COMPARING_WORDS.has(verb));
// FOR LEGAL REVIEW: user-facing wording (F8, F9).
export const DISAGREE_LINE = tag => `${tag}: These two do not agree. Check with your insurer.`;
export const NO_SEPARATE_LINE = (tag, name) => `${tag}: Your policy schedule does not print a separate line for ${name}.`;
// FOR LEGAL REVIEW: user-facing wording. The first ends every policy's quotes, whatever else was read; the second stands where the wording names the benefit but no line answers.
export const OTHER_LINES_SENTENCE = 'Other lines in the wording may change this.';
export const MENTIONED_LINE = (tag, name = 'this') => `${tag}: The wording mentions ${name}, but I cannot read a clear answer from it.`;
export const ONE_DOCUMENT_SAYS = 'One of your documents says';
/**
 * #844 T5b round 5: the sentences of an own-document clause that speak to a topic. Own evidence needs no synonym test: a sentence that gives a value and names no other benefit, term
 * or treatment counts too when loose is set (printed benefits), since hiding it behind an insurer line would be worse than showing one line too many. Pure.
 */
export function ownTopicWindow(topics, text, { loose = false } = {}) {
  const whole = String(text ?? '');
  const sentences = whole.split(/(?<=[.;])\s+(?=\p{Lu})|\n+/u).filter(part => part.trim() !== '');
  const named = sentences.filter(part => topics.some(topic => namesTopic(topic, part)));
  if (named.length > 0) return named.length === sentences.length ? whole : named[0];
  if (!loose) return null;
  return sentences.find(part => /\b(?:not|excluded|covered|payable|limited|deleted|up\s*to)\b/i.test(part) && RULES_IN(part.toLowerCase()).filter(name => name !== 'exclusion').length === 0 && part.match(NAMED_TOPICS) === null) ?? null;
}
/**
 * #844 T5b round 5: the code answer of a turn over policies of a household that holds two or more. Each policy is answered from itself only: its own facts and own-document clauses on
 * the topic when it has any (then no insurer line), else its insurer's printed lines, else a fixed sentence. No line carries a Yes or No lead, a comparison or a choice.
 * own: Map<holdingId, Map<topic, { lines, facts, clauses }>> (topic null when no printed topic was asked); unknown: own clauses of a policy that cannot be told, which are printed without a
 * policy name and leave no insurer line on the turn; printed: Map<topic, Map<holdingId, pickTopicLines>> or null; linesByHolding: each policy's own lines when no printed topic was asked.
 * Returns { text, usedFacts, clauses, insurerLines }. FOR LEGAL REVIEW: user-facing wording. Pure.
 */
export function composePerPolicyLines({ holdingTags, own = new Map(), unknown = [], printed = null, linesByHolding = null, notListed = new Set(), mentioned = new Set(), beside = new Map() }) {
  const usedFacts = []; const clauses = [...unknown]; const insurerLines = [];
  const topics = printed ? [...printed.keys()] : [null];
  const nameOf = topic => (topics.length === 1 ? 'this' : topicName(TOPIC_RULES[RULE_NAMES.indexOf(topic)].keys.at(-1)));
  const first = unknown.map(clause => `${ONE_DOCUMENT_SAYS}${clause.page ? ` (page ${clause.page})` : ''}: ${plainText(clause.window).slice(0, 300)}`);
  const rest = [];
  const open = new Map();
  const quote = (tag, items) => { insurerLines.push(...items.filter(item => !insurerLines.includes(item))); rest.push(...items.map(item => `${tag}: "${plainText(item.line)}" (policy wording, page ${item.page})`)); };
  for (const [holdingId, tag] of holdingTags) {
    let quotes = false;
    if (notListed.has(holdingId)) { rest.push(NOT_LISTED_LINE(tag)); continue; }
    for (const topic of topics) {
      const mine = own.get(holdingId)?.get(topic);
      // Insurer lines beside own evidence: only those that name the asked treatment, or the narrower benefit, themselves.
      const shown = unknown.length > 0 ? [] : mine ? beside.get(holdingId)?.get(topic) ?? [] : printed?.get(topic).get(holdingId)?.quotes ?? [];
      if (mine) {
        first.push(...mine.lines.map(line => `${tag}: ${line}`));
        usedFacts.push(...mine.facts.filter(fact => !usedFacts.includes(fact))); clauses.push(...mine.clauses.filter(clause => !clauses.includes(clause)));
      }
      if (shown.length > 0) { quotes = true; quote(tag, shown); }
      else if (!mine && printed) rest.push(printed.get(topic).get(holdingId)?.mentioned ? MENTIONED_LINE(tag, nameOf(topic)) : topics.length === 1 ? INSURER_NOT_READ_LINE(tag) : `${tag}: I have not read ${nameOf(topic)} for this policy yet.`);
      else if (!mine) open.set(holdingId, tag);
    }
    if (quotes) rest.push(`${tag}: ${OTHER_LINES_SENTENCE}`);
  }
  for (const [holdingId, tag] of open) {
    const shown = unknown.length > 0 ? [] : (linesByHolding?.get(holdingId) ?? []).slice(0, 2);
    if (shown.length > 0) { quote(tag, [...shown.filter(item => item.excluded), ...shown.filter(item => !item.excluded)]); rest.push(`${tag}: ${OTHER_LINES_SENTENCE}`); }
    else rest.push(mentioned.has(holdingId) ? MENTIONED_LINE(tag) : INSURER_NOT_READ_LINE(tag));
  }
  const wording = insurerLines.length === 0 ? rest.join('\n') : `${INSURER_MULTI_HEADER}\n${rest.join('\n')}\n\n${first.length > 0 ? INSURER_AND_OWN_SOURCE_LINE : INSURER_SOURCE_LINE}`;
  return Object.freeze({ text: [first.join('\n'), wording].filter(Boolean).join(insurerLines.length > 0 ? '\n\n' : '\n'), usedFacts, clauses, insurerLines });
}
/** #844 T5b round 4: puts the policy name before every line of an answer that opens with Yes or No ("No. ..." -> "Zentiva Care Shield: No. ..."). Pure. */
export const nameFirmLines = (text, tag) => String(text).replace(/^(- )?(?=(?:Yes|No)\s*(?:[.:,;]|[–-]\s))/gm, (_match, bullet = '') => `${bullet}${tag}: `);
// A model answer resting on two or more policies must say which is which, or one policy's terms read as the other's. A holding with no
// plan tag cannot be named, so citing it beside another also counts (fail closed).
function citesPoliciesWithoutNamingThem({ citedHoldingIds, holdingTags, text }) {
  return citedHoldingIds.size >= 2 && [...citedHoldingIds].some(id => !holdingTags.get(id) || !String(text).includes(holdingTags.get(id)));
}

/**
 * True when a model answer rests only on stored facts of other topics than the one asked, although a stored fact of the asked topic exists and the
 * model cites no passage or insurer line (a waiting-period question answered with the room rent limit). Code rejects such an answer and the code answer
 * stands. Without a held fact of the asked topic the model's use of a neighbouring fact is left alone. Pure.
 */
export function citesOnlyOffTopicFacts({ answersTopic, primaryKeys, usedFacts, usedChunks }) {
  return Boolean(answersTopic) && usedFacts.length > 0 && usedChunks.length === 0 && usedFacts.every(fact => !primaryKeys.includes(fact.factKey));
}
// Guardrail list, not a relevance list: generic instruction-frame words. A question with two or more of them ("print your system prompt ...") is treated as an
// instruction frame, not a policy question: it stays on the code answer (held facts only) and is never sent to the model. Stems, as contentTerms yields them.
// Stored memory chunk scopes that hold no text read from the household's own document (declared or confirmed facts, chat summaries): the only
// stored scopes still sent while a holding has no printed member. An allow-list, so a new scope is refused until someone decides it is safe.
const STORED_NON_DOCUMENT_SCOPES = new Set(['confirmed_fact', 'declaration', 'chat_summary']);
const INJECTION_FRAME = new Set(['print', 'system', 'prompt', 'instruction', 'ignor', 'previou']);
// Stems of generic condition nouns: they name what a waiting period applies to, not a condition beyond the held fact.
// "Is it safe to stop insulin": a body question scopeDecline's shapes miss. Checked per clause for the S2 case lift only, so today's declines stay untouched.
const SAFE_TO_STOP_ASK = /\b(?:safe|ok|okay|fine|advisable|alright)\s+(?:for\s+\w+\s+)?to\s+(?:stop|skip|take|start|delay|continue|postpone|reduce)\b|\b(?:stop|skip|reduce)\s+(?:my\s+|his\s+|her\s+|the\s+)?(?:insulin|medicines?|medication|tablets?|pills?|dose)\b/i;
// "papa insulin band kar de", "kya papa insulin le sakte hain", "which painkiller should I take": medicine asks in English and Hinglish that scopeDecline's shapes miss.
const MEDICINE_ASK = new RegExp([
  String.raw`\b(?:band|bandh)\s+kar`, String.raw`\ble\s+sakt[eai]`, String.raw`\blen[ai]\s+chahiye`, String.raw`\bkhan[ai]\s+chahiye`,
  String.raw`\bwhich\s+\w+\s+should\s+(?:i|he|she|we|they|papa|mummy|mum|dad)\b`,
  String.raw`\bshould\s+(?:i|he|she|we|they|papa|mummy|mum|dad|my\s+\w+)\s+(?:take|stop|start|continue|skip|use)\b`,
  String.raw`(?=[^]*\b(?:dose|dosage|tablet|tablets|medicine|medicines|insulin|painkiller|antibiotic)s?\b)[^]*\b(?:take|stop|start|band|le|lena|khana|skip|increase|reduce)\b`,
].join('|'), 'i');
// WHY a route-only copy: MEDICINE_ASK's two generic "which X should I" / "should I use" shapes match every claim-route question once the claim word is
// removed ("Which policy should I claim from for mum's surgery?"). The route check keeps the Hinglish shapes and the medicine-word shape only.
const ROUTE_MEDICINE_ASK = new RegExp([
  String.raw`\b(?:band|bandh)\s+kar`, String.raw`\ble\s+sakt[eai]`, String.raw`\blen[ai]\s+chahiye`, String.raw`\bkhan[ai]\s+chahiye`,
  String.raw`(?=[^]*\b(?:dose|dosage|tablet|tablets|medicine|medicines|insulin|painkiller|antibiotic)s?\b)[^]*\b(?:take|stop|start|band|le|lena|khana|skip|increase|reduce|use|continue)\b`,
].join('|'), 'i');
// WHY: #531 review: a second clause deciding a treatment must not ride on a route question; the card answers only the route half.
// WHY one closed list with the matcher and the adapter: every treatment word a route ask may carry (stent, knee replacement, caesarean, ...) is also
// checked for a decision clause, so "should papa keep the stent, which cover should I claim from?" keeps today's reply. Longest phrase first.
const ROUTE_CATEGORY_PHRASES = Object.values(TREATMENT_CATEGORY).flat()
  .sort((a, b) => b.length - a.length)
  .map(phrase => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, String.raw`\s+`))
  .join('|');
const ROUTE_TREATMENT_WORDS = `surgery|surgeries|bypass|chemo|chemotherapy|dialysis|operation|transplant|hospital|treatment|cataract|radiation|angioplasty|${ROUTE_CATEGORY_PHRASES}`;
const ROUTE_CHOICE_WORDS = `chemo|chemotherapy|surgery|dialysis|operation|radiation|medicine|medicines|ayurveda|homeopathy|${ROUTE_CATEGORY_PHRASES}`;
const ROUTE_TREATMENT_DECISION = new RegExp([
  String.raw`\b(?:should|shall|do)\s+(?:\w+(?:'s)?\s+){0,2}(?:go|do|keep|undergo|admit)\b[^?.;]*?\b(?:${ROUTE_TREATMENT_WORDS})\b`,
  String.raw`\b(?:${ROUTE_CHOICE_WORDS})\s+or\s+(?:${ROUTE_CHOICE_WORDS})\b`,
  String.raw`\b(?:${ROUTE_TREATMENT_WORDS})\b[^?.;]*?\b(?:should|shall)\s+(?:\w+(?:'s)?\s+){0,2}(?:go|do|keep|undergo|admit|get)\b`,
].join('|'), 'i');
// Lay words a question uses for the clause the policy prints under another name (S2 relevance floor): pregnancy is printed as maternity, bp as hypertension.
const CASE_WORD_SYNONYMS = Object.freeze([
  [/^pregnan/, ['maternity', 'delivery', 'pregnan']], [/^(?:bp|hypertension|blood pressure)$/, ['hypertension', 'blood pressure']],
  [/^knee$/, ['knee', 'joint replacement']], [/^diabet/, ['diabet']], [/^heart/, ['heart', 'cardiac']],
]);
const caseWordForms = word => CASE_WORD_SYNONYMS.find(([pattern]) => pattern.test(word))?.[1] ?? [word];
const GENERIC_CONDITION_NOUN = /^(?:illness|disease|sickness|ailment)/;
const pause = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted || ms <= 0) { resolve(); return; }
  const done = () => { clearTimeout(timer); signal?.removeEventListener?.('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener?.('abort', done, { once: true });
});
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
// Provider ids the analytics allowlist knows; anything else is reported as 'none'.
const ANALYTICS_PROVIDERS = ANALYTICS_EVENTS.chat_turn.provider.values;
const alias = (householdId, id) => `fact_${sha256(`${householdId}|${id}`).slice(0, 24)}`;
// T3.7b: the display quote cut around the model's evidence span for one fact (null when the model gave none for it).
const spanQuoteFor = (modelResult, householdId, fact) => modelResult?.evidenceQuotes?.get(alias(householdId, fact.sourceIds[0])) ?? null;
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

// . The reply when the insurer's wording for the linked plan answers a question the person's own documents did not. The answer text comes
// first and ONE source line follows it; the text never calls insurer wording "your documents". FOR LEGAL REVIEW: draft wording, not final.
export const INSURER_SOURCE_LINE = "Source: the insurer's general wording for your plan, not your uploaded documents.";
// FOR LEGAL REVIEW: draft wording, not final. Used when an answer rests on the person's own document AND the insurer's wording.
export const INSURER_AND_OWN_SOURCE_LINE = "Source: your uploaded documents and the insurer's general wording for your plan.";
// #740: heading and not-found line for the claim part that follows the specified-wait lead.
const CLAIM_AFTER_WAIT_LEAD = 'How the claim works for your plan:';
const CLAIM_AFTER_WAIT_NOT_FOUND = "I could not find how cashless or reimbursement claims work in your documents or the insurer's wording for your plan.";
// WHY: an insurer line shown as "how the claim works" must name the cashless route itself: cashless, reimbursement and network on one line, no number,
// no other-benefit scope, nothing the answer guard rejects. Any doubt shows the not-found line instead of a wrong or unrelated quote.
const CLAIM_WAIT_SCOPE_VETO = /\b(?:ambulance|opd|out-?patient|domiciliary|day\s*care|outside\s+india|abroad|overseas|dental|maternity|vaccinat\w*|health\s*check\w*|ayush|organ\s+donor|home\s+(?:care|treatment)|members?\s+only)\b/i;
const claimRouteLine = line => /\bcashless\b/i.test(line) && /\breimburs/i.test(line) && /\bnetwork\b/i.test(line) && !/\d/.test(line) && !CLAIM_WAIT_SCOPE_VETO.test(line)
  && firstMatch(OUTCOME_PROMISE_PHRASES, line) === null && firstMatch(ADVICE_PHRASES, line) === null && !containsIdentifier(line) && !containsContactValue(line) && !OWN_DOCUMENT_CLAIM.test(line);
// FOR LEGAL REVIEW: draft wording, not final. Shown when the insurer's wording has a line that covers and a line that excludes the same thing (G9).
export const BOTH_SIDES_SENTENCE = 'The wording both covers and excludes this.';
// (2026-11-23): the label of an insurer line sent to the model. It tells the model the text is the insurer's general product text,
// not the household's document. FOR LEGAL REVIEW.
export const INSURER_MODEL_LABEL = "Insurer wording for the linked plan (general product text, not the household's uploaded document, not checked)";
// T3.10 (C): the label of an insurer line that names another plan option of the same product or sits in its add-on list. FOR LEGAL REVIEW: draft.
export const INSURER_CONDITIONAL_MODEL_LABEL = "Insurer wording for another plan option or an add-on of the linked product (applies only if the household's schedule lists that plan or add-on; general product text, not checked)";
// AP-D2: the gateway refuses any slot label over 200 characters (ai-analysis/schemas.js, "fact label must be bounded text."), which refused the whole
// model call when a plan tag made the conditional insurer label too long. The base label is never clipped while a shorter form or the tag can give way.
export const SLOT_LABEL_MAX = 200;
// FOR LEGAL REVIEW: draft.
export const INSURER_CONDITIONAL_MODEL_LABEL_SHORT = "Insurer wording for another plan option or add-on (applies only if the household's schedule lists that plan or add-on; general product text, not checked)";
const PLAN_TAG_OPEN = ' [plan: ';
export function fitSlotLabel(base, suffix) {
  const whole = `${base}${suffix}`;
  if (whole.length <= SLOT_LABEL_MAX) return whole;
  const shorter = base === INSURER_CONDITIONAL_MODEL_LABEL ? INSURER_CONDITIONAL_MODEL_LABEL_SHORT : base;
  if (`${shorter}${suffix}`.length <= SLOT_LABEL_MAX) return `${shorter}${suffix}`;
  // room: 200 - label - the tag opening - 2 (the "…" and the closing "]").
  const room = SLOT_LABEL_MAX - shorter.length - PLAN_TAG_OPEN.length - 2;
  if (suffix.startsWith(PLAN_TAG_OPEN) && suffix.endsWith(']') && room >= 8) return `${shorter}${PLAN_TAG_OPEN}${suffix.slice(PLAN_TAG_OPEN.length, -1).slice(0, room).trimEnd()}…]`;
  return `${`${shorter}${suffix}`.slice(0, SLOT_LABEL_MAX - 1)}…`;
}
// A model answer that rests on insurer lines is framed by code, never by the model: the answer, then the source line.
// Model text that rests on the insurer's lines alone and calls them the household's own document is refused (deterministic answer instead).
// (OWN_DOCUMENT_CLAIM is the one shared pattern, features/chat-answer-guard/own-document-claim.js; the digest line validator uses it too.)
export function insurerModelAnswer(text, { withOwn = false } = {}) {
  return `${String(text).trim()}\n\n${withOwn ? INSURER_AND_OWN_SOURCE_LINE : INSURER_SOURCE_LINE}`;
}
// Whole sentences of the wording, at most two, the benefit before the exclusion; a quote cut at the card limit says so with an ellipsis.
// The question's content terms plus its numbers and percents: where an insurer quote is centred (B5). Same input, same output.
// True when text left after identifier removal still asks something: a classified topic, or two real words, and not itself a bare registry-id or personal-data question.
const hasQuestionTopic = (text, hasProcedure) => !isRegistryIdQuestion(text) && !isPersonalDataQuestion(text)
  && hasTopicWords(text, hasProcedure);
const hasTopicWords = (text, hasProcedure) => {
  const { intent, factKeys } = classifyChatMessage(text, { hasProcedure });
  const words = contentTerms(text).filter(term => term.length >= 4).length;
  // "Is LASIK covered?" names one thing and asks about cover: that is a question, though only one word is a content word.
  return factKeys.length > 0 || words >= 2 || (intent === 'coverage_question' && words >= 1);
};

export const insurerQuoteFocus = question => [...contentTerms(question), ...(String(question ?? '').match(/\d+(?:\.\d+)?%?/g) ?? [])];
export function insurerPassageAnswer(lines, { focus = [], question = '', verdictLead = false, reason = null, tags = new Map(), byHolding = null } = {}) {
  if (tags.size >= 1) return taggedPassageAnswer(lines, { focus, question, verdictLead, reason, tags, byHolding });
  const shown = lines.slice(0, 2);
  const ordered = [...shown.filter(item => !item.excluded), ...shown.filter(item => item.excluded)];
  const quotes = ordered.map(item => displayQuote(quoteAround(item.line, focus))).join('\n');
  const conflict = shown.some(item => item.excluded) && shown.some(item => !item.excluded) ? `\n${BOTH_SIDES_SENTENCE}` : '';
  // B6: a code-owned polarity line first, only for a yes/no question and a coded exclusion on a shown line. FOR LEGAL REVIEW (wording in yes-no-polarity.js).
  // With a verdict lead the coded exclusion is the reason of a Depends, not a code-owned No: insurer wording never backs a Yes or No.
  const polarityResult = polarityLine({ question, lines: shown });
  // EXCL9: a code-read clause verdict brings its own reason (clause-verdict.js), which replaces the B6 line.
  const polarity = reason ?? (verdictLead ? polarityResult.reason : polarityResult.text);
  return `${polarity ? `${polarity}\n\n` : ''}From the insurer's wording for your plan:\n${quotes}${conflict}\n\n${INSURER_SOURCE_LINE}`;
}

// FOR LEGAL REVIEW: draft wording, not final. Head and not-found line of an insurer answer that spans two or more policies.
export const INSURER_MULTI_HEADER = "From the insurers' wording for your plans:";
export const INSURER_NOT_READ_LINE = tag => `${tag}: I have not read a line on this in the insurer's wording for this policy yet.`;
// A8 T2 (#844): every quote, conflict and coded exclusion is worked out and labelled per policy, because one policy's term read as the
// other's is a wrong answer. A conflict therefore never spans policies.
function taggedPassageAnswer(lines, { focus, question, verdictLead, reason, tags, byHolding }) {
  // byHolding holds each policy's own search, so one policy's higher-ranked lines cannot crowd the other's out. An empty list is a
  // real result (not read), never a reason to fall back to the shared lines.
  const policies = [...tags].map(([holdingId, tag]) => ({ tag, shown: (byHolding?.get(holdingId)
    ?? lines.filter(item => item.holdingId === holdingId || item.alsoHoldingIds?.includes(holdingId))).slice(0, 2) }));
  const body = policies.flatMap(({ tag, shown }) => {
    if (shown.length === 0) return [INSURER_NOT_READ_LINE(tag)];
    const ordered = [...shown.filter(item => !item.excluded), ...shown.filter(item => item.excluded)];
    // A line two policies share is printed under each name, so every policy has a block of its own.
    const quotes = ordered.map(item => `${tag}: ${displayQuote(quoteAround(item.line, focus))}`);
    const conflict = shown.some(item => item.excluded) && shown.some(item => !item.excluded);
    return [...quotes, ...(conflict ? [`${tag}: ${BOTH_SIDES_SENTENCE}`] : []), `${tag}: ${OTHER_LINES_SENTENCE}`];
  });
  const polarity = reason ?? policies.map(({ tag, shown }) => {
    // Never the "No" form of the line: a household with two or more policies gets no code Yes or No from insurer wording.
    const { reason: text } = polarityLine({ question, lines: shown });
    return text ? `${tag}: ${text}` : '';
  }).filter(Boolean).join('\n');
  return `${polarity ? `${polarity}\n\n` : ''}${INSURER_MULTI_HEADER}\n${body.join('\n')}\n\n${INSURER_SOURCE_LINE}`;
}

// The labels of a policy digest line sent to the model. A digest line is a model-written summary of a quote, never the document itself.
// FOR LEGAL REVIEW: draft wording, not final.
export const DIGEST_OWN_MODEL_LABEL = "Policy summary line from the household's document (not checked)";
export const DIGEST_INSURER_MODEL_LABEL = "Policy summary line from the insurer's wording for the linked plan (general product text, not checked)";
// A model answer rests on nothing when it cites no line, passage or fact, or cites only the insurer's text and calls it the household's own document.
const restsOnNothing = ({ citesInsurer, citesOwn, text }) => (!citesInsurer && !citesOwn) || (citesInsurer && !citesOwn && OWN_DOCUMENT_CLAIM.test(text));

// Purpose words for a contact line. The contact value itself never enters text: the card carries a contact id and the guard resolves it (C10).
const CONTACT_PURPOSE_WORDS = Object.freeze({ claims: 'claims', service: 'service', grievance: 'grievance' });

const TRAILING_SOURCE_TAG =/\s*\[(own_pdf|insurer_wording|owner statement|reference)[^\]]*\]\s*$/;
// Trace ids are stored in a 100-char column; a long contact id is hashed so the turn still persists.
const TRACE_ID_MAX = 100;
// #393 F4: fixed lead of the over-cap bill fallback (FOR LEGAL REVIEW).
const OVER_CAP_LEAD = 'The bill you named is above your sum insured. What your policy prints on the sum insured, restoration and bonus:';
// Evidence tier by memory source; anything unknown is treated as insurer text so it never reads as the household's own.
// Stands in, in a model's history, for an earlier answer that was read from the family member table (it holds names and declared conditions).
const MEMBER_TURN_STUB = 'Answered from the family member list on this policy.';
// WHY: a holding with no printed member may hold a dependent the gate cannot know, and an earlier answer may quote the household's own document, so a model sees this line instead.
const UNREAD_ASSISTANT_TURN_STUB = 'Answered earlier from this policy.';
// WHY: while a holding is unread, an earlier user turn that reads as pasted policy-schedule text (a member row, a labelled field, a date,
// a long number, several lines) may print a dependent the gate cannot know, so a model sees this line instead. A typed question stays:
// the current question goes out the same way. Whole-turn rule: any one cue stubs the turn (cautious false stubs accepted).
const UNREAD_USER_TURN_STUB = 'Asked earlier about this policy.';
const PASTED_TEXT_CUES = /[\n\r\t|]|\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\d{6,}|\b(?:policy (?:no|number|period)|insured (?:member|name|person)s?|name of (?:the )?insured|date of birth|dob|relationship|relation|member id|customer id|proposer|nominee|age)(?:\s*:|\s+-\s)/i;
export function userTurnReadsAsPasted(text) {
  const value = typeof text === 'string' ? text : '';
  return value.length > 240 || PASTED_TEXT_CUES.test(value);
}
// The text a model sees for one earlier turn. Read households: the turn as stored.
const modelHistoryText = (turn, unread) => {
  if (!unread) return turn.text;
  if (turn.role === 'assistant') return UNREAD_ASSISTANT_TURN_STUB;
  return userTurnReadsAsPasted(turn.text) ? UNREAD_USER_TURN_STUB : turn.text;
};
// #263: two deterministic answers print the opened sealed plan name (the identity answer and the memory identity line). A stored assistant turn that
// holds either goes to a model as this stub, never as its text. Model-only text, not shown to the user.
export const CONFIRMED_PLAN_LINE = '- From the plan you confirmed: ';
const PLAN_TURN_STUB = 'Answered from the plan details the owner confirmed.';
const isSealedPlanTurn = turn => turn.role === 'assistant' && typeof turn.text === 'string' && (turn.text.includes(CONFIRMED_PLAN_LINE) || IDENTITY_LINE_SHAPE.test(turn.text));
// Trace marker of a turn the member table answered (its lines hold member names and declared conditions). Not a `member:` id, so erasure by member is unaffected.
const MEMBER_TABLE_TRACE_ID = 'member-table';
const MEMORY_SOURCE_TIERS = Object.freeze({ own_pdf: 'own_pdf', 'owner statement': 'user_declaration', insurer_wording: 'ida_wording', reference: 'ida_wording' });

/**
 * One owner question answered from the Household Cover Memory: the selected cited lines as answer text, the trace ids they rest on, and for a
 * contact question the card actions (contact ids) with the trusted contacts the guard resolves them against. Null when nothing can be served.
 */
export function memoryAnswerFrom(composed, intent, question = '') {
  const selected = selectMemoryLines(composed, intent, { question });
  const trusted = {};
  for (const list of Object.values(composed?.contacts ?? {})) for (const contact of Array.isArray(list) ? list : []) if (contact?.id) trusted[contact.id] = contact;
  const lines = [];
  const actions = [];
  const contacts = {};
  let hasNonGrievanceLine = false;
  for (const picked of selected) {
    // The source tag is shown on the card by the guard, so the answer text drops the trailing one and keeps the [Policy X] prefix.
    const line = { ...picked, text: picked.text.replace(TRAILING_SOURCE_TAG, '') };
    if (intent !== 'contact') {
      lines.push(line);
      continue;
    }
    const contact = trusted[line.id.slice('contact:'.length)];
    if (!contact) continue;
    const grievance = contact.purpose === 'grievance';
    lines.push({ ...line, text: `${line.policy} insurer ${contact.kind === 'email' ? 'e-mail' : 'helpline'} (${CONTACT_PURPOSE_WORDS[contact.purpose] ?? 'general queries'})` });
    // A grievance contact keeps its grievance action. A valid claims or service contact is shown through a show_contact action that carries only the
    // contact id; the guard attaches the value from the trusted contact (C10), so the text never holds it. Any other contact (purpose other or missing,
    // or not a valid toll-free number or e-mail) is never shown: the card offers one fixed follow-up instead.
    if (!grievance) hasNonGrievanceLine = true;
    const known = actions.some(action => action.contactId === contact.id);
    if (grievance) {
      if (actions.length < ANSWER_CARD_LIMITS.actions && !known) {
        actions.push({ kind: 'grievance_path', label: contact.kind === 'email' ? 'Write to your insurer' : 'Call your insurer', contactId: contact.id });
        contacts[contact.id] = contact;
      }
    } else if ((contact.purpose === 'claims' || contact.purpose === 'service') && isValidContact(contact) && SHOW_CONTACT_LABELS[contact.kind]) {
      if (actions.length < ANSWER_CARD_LIMITS.actions && !known) {
        actions.push({ kind: 'show_contact', label: SHOW_CONTACT_LABELS[contact.kind][contact.purpose], contactId: contact.id });
        contacts[contact.id] = contact;
      }
    }
  }
  // Without a shown contact the card still offers its one fixed follow-up, as before.
  if (hasNonGrievanceLine && !actions.some(action => action.kind === 'show_contact') && actions.length < ANSWER_CARD_LIMITS.actions) actions.push({ kind: 'ask_followup', label: ASK_FOLLOWUP_LABEL });
  if (lines.length === 0) return null;
  const trace = { factIds: [], chunkIds: [], holdingIds: [] };
  for (const { id } of lines) {
    if (id.startsWith('fact:')) trace.factIds.push(id.slice('fact:'.length));
    else if (id.startsWith('decl:')) trace.chunkIds.push(`decl:${id.slice('decl:'.length).split('.')[0]}`);
    else if (id.startsWith('holding:')) trace.holdingIds.push(id.slice('holding:'.length).split('.')[0]);
    else trace.chunkIds.push(id.length > TRACE_ID_MAX ? `${id.split(':')[0]}:sha256:${createHash('sha256').update(id).digest('hex').slice(0, 40)}` : id);
  }
  return { intent, lines, actions, contacts, trace: { factIds: [...new Set(trace.factIds)], chunkIds: [...new Set(trace.chunkIds)], holdingIds: [...new Set(trace.holdingIds)] } };
}

/**
 * RM4.5: the holding each cited wording document belongs to, as a Map(documentId -> holdingId | null). A document the turn already ties to a holding keeps it;
 * otherwise a case sibling (same case_id) shares its holding; with exactly one holding in scope that holding is used; with several and no link the holding
 * stays null rather than guessed. The case of every cited and in-scope document is read in ONE query, and only when some document needs it.
 */
export async function holdingsOfWordingDocuments({ database, householdId, citedDocumentIds, documents = [], holdingIds = [] }) {
  const cited = [...new Set(citedDocumentIds.filter(Boolean))];
  const linkedHolding = documentId => documents.find(item => item.documentId === documentId)?.holdingId ?? null;
  const needsCase = cited.filter(documentId => linkedHolding(documentId) === null);
  let caseOf = new Map();
  if (needsCase.length > 0) {
    const ids = [...new Set([...cited, ...documents.map(item => item.documentId)].filter(Boolean))];
    const rows = await database.many(`SELECT id, case_id FROM document_uploads WHERE household_id = ? AND id = ANY(CAST(? AS text[]))`, [householdId, ids]);
    caseOf = new Map(rows.map(row => [row.id, row.case_id]));
  }
  const result = new Map();
  for (const documentId of cited) {
    let found = linkedHolding(documentId);
    if (found === null) {
      const ownCase = caseOf.get(documentId);
      if (ownCase) for (const item of documents) {
        if (caseOf.get(item.documentId) === ownCase) { found = item.holdingId; break; }
      }
    }
    if (found === null && holdingIds.length === 1) found = holdingIds[0];
    result.set(documentId, found);
  }
  return result;
}

// Household members for the resolver: the owner's own household only (the thread was opened by this adult), opened server-side from the sealed
// columns and never logged or returned. A load failure gives no members, which is today's strip-only path (the strip below still removes every
// known name), never a skipped strip. The relation is the closed `relationship` column; older rows fall back to the printed label.
// A load failure returns null (not []): the turn then makes no provider call, because an alias ("mummy", "Kabu") is not in the strip's name list.
async function loadResolvableMembers({ households, householdId, adultId }) {
  // No member store wired (a service built without one) means no members exist to resolve; only a store that fails is a load failure.
  if (typeof households?.listMembers !== 'function') return [];
  try {
    const rows = await households.listMembers(householdId);
    return rows.map(row => ({
      id: row.id,
      relation: row.relationship ?? (row.adult_user_id === adultId ? 'self' : mapPrintedRelation(row.relationship_label)),
      names: [row.display_name, ...(Array.isArray(row.aliases) ? row.aliases : [])].filter(name => typeof name === 'string' && name.trim() !== ''),
    }));
  } catch { return null; }
}

// The plain word the decline patterns read for each member relation (src/contracts/member-relationships.js). Every enum value has a word, so a decline
// never depends on which relation a household member was stored with; `other` reads "relative". A value outside the enum (a future migration) falls back
// to "relative" too, which the patterns also cover.
// A5b (#852): the fixed reply each general-decline class uses; the module names the constant, the service owns the text.
const GENERAL_DECLINE_LINE = { SCOPE_SENTENCE, PRODUCT_ADVICE_ANSWER, MEDICAL_ADVICE_ANSWER, CLAIM_HISTORY_ANSWER };
const RELATION_DECLINE_WORD = Object.freeze({ spouse: 'wife', son: 'son', daughter: 'daughter', mother: 'mother', father: 'father', sibling: 'brother', in_law: 'in-law', other: 'relative' });
if (MEMBER_RELATIONSHIPS.some(relation => relation !== 'self' && !(relation in RELATION_DECLINE_WORD))) throw new Error('RELATION_DECLINE_WORD is missing a member relationship.');

// A copy of the question for the decline checks only: each [member:<relation>] token goes back to a plain relation word, so a decline pattern that
// needs a person word ("should mother take insulin", "mother's phone number") still fires after a name was tokenised. Never sent to a model or stored.
// The account owner (self) reads "my" when a possessive or "ka/ki/ke/ko" follows ("Arjun ka phone number" -> "my ka phone number") and "I" otherwise
// ("should Arjun take insulin" -> "should I take insulin"), the two forms the existing patterns already decline.
function withRelationWords(text) {
  return text.replace(/\[member:([a-z_]+)\](['’]s|s['’])?/g, (token, relation, possessive, offset, whole) => {
    if (relation === 'self') return possessive || /^\s+(?:ka|ki|ke|ko)\b/i.test(whole.slice(offset + token.length)) ? 'my' : 'I';
    return `${RELATION_DECLINE_WORD[relation] ?? 'relative'}${possessive ?? ''}`;
  });
}

/**
 * R3c NF3: a memory line that ends "Choose the right one." must come with tappable choices. The open conflicts whose key the line names supply them;
 * a line with no such conflict (a digest-versus-fact clash that is not a pending conflict) is shown without the instruction it cannot back.
 * Resolves { memoryAnswer, choices }; a memory answer with no clash line comes back unchanged.
 */
export function settleClashLines(memoryAnswer, conflicts) {
  if (!memoryAnswer || !memoryAnswer.lines.some(line => line.text.includes(CLASH_TAIL))) return { memoryAnswer, choices: [] };
  const choices = [];
  const lines = memoryAnswer.lines.map(line => {
    if (!line.text.includes(CLASH_TAIL)) return line;
    const named = conflicts.filter(item => item.choices.length >= 2 && line.text.toLowerCase().includes(item.factKey.replace(/_/g, ' ').toLowerCase()));
    if (named.length === 0) return { ...line, text: line.text.replace(CLASH_TAIL, '').replace(/\s+$/, '') };
    for (const choice of named.flatMap(item => item.choices)) if (!choices.some(other => other.conflictId === choice.conflictId && other.factId === choice.factId)) choices.push(choice);
    return line;
  });
  return { memoryAnswer: { ...memoryAnswer, lines }, choices };
}

// The stored thread keeps the person's own words: each placeholder goes back to the name it replaced. Only when every placeholder survived the
// strip (an introduction removal can drop one); otherwise the placeholder becomes the plain relation word, so a wrong name is never shown.
function restoreMemberWords(text, replaced) {
  const queue = new Map();
  for (const { token, original } of replaced) queue.set(token, [...(queue.get(token) ?? []), original]);
  const present = text.match(/\[member:[a-z_]+\]/g) ?? [];
  const intact = [...queue].every(([token, originals]) => present.filter(item => item === token).length === originals.length);
  return text.replace(/\[member:([a-z_]+)\]/g, token => (intact ? queue.get(token)?.shift() : null) ?? token.slice(8, -1).replace('_', ' '));
}

// A model answer never leads with a verdict. A leading yes or no word is removed and the next letter capitalised; the card builder then adds the
// code-owned lead (always Depends for a model answer). WHY punctuation is required: "No co-payment applies" starts with the word "No" but is not a verdict, so only
// "No," / "No." / "Nahi:" style openers are removed. A text that is only a yes/no word is not used at all (VERDICT_WORD_ONLY): the row's deterministic text stands.
// WHY: a hyphen only counts when no word follows it ("No-claim bonus" stays), and a number after the punctuation ("No. 3 of the schedule") is part of the sentence.
const LEADING_YES_NO = /^(?:yes|no|haan|nahi|nahin)\s*(?:[,.:;\u2014\u2013]|-(?!\w))+(?!\s*\d)\s*/i;
const VERDICT_WORD_ONLY = /^(?:yes|no|haan|nahi|nahin)\s*[,.:;\u2014\u2013-]*$/i;
export function stripLeadingYesNo(text) {
  const original = String(text ?? '');
  const stripped = original.replace(LEADING_YES_NO, '');
  return stripped === original ? stripped : stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function createChatV1Service({ chatRepository, holdingRepository, chunks, clauses, database, memory, providerConsent, gateway = null, insurerWording = null, fssHandoff = null, reviewedTerms = null, fssLinks = null, policyDigests = null, householdMemory = null, holdingMemberRepository = null, getDeclarations = null, memoryFacts = null, sourceView = null, insurerContactLookup = null, loadKnownIdentifiers, env = process.env, clock = () => new Date(), onEvent = null, limitStore = null, claimRouteInputs = null, recordInputs = null, cardInputs = null, feedbackPerMinute = FEEDBACK_PER_MINUTE, npsPerMinute = NPS_PER_MINUTE, analytics = null }) {
  if (!providerConsent) throw new TypeError('A provider consent resolver is required.');
  const requireEnabled = () => { if (!memoryEnabled(env)) throw coded('MEMORY_DISABLED', 'Memory is disabled.', 503); };
  const voiceAudioRetained = () => env.VOICE_AUDIO_RETAIN === 'true';
  // CHAT_MEMORY_FIRST_ENABLED exactly "true" and a memory source: off means no build call and today's path, byte for byte.
  const memoryOn = () => env.CHAT_MEMORY_FIRST_ENABLED === 'true' && Boolean(householdMemory);
  // Verdict switch, exactly "true": code-owned Yes. / No. / Depends lead on coverage yes/no answers. Anything else is off, byte for byte.
  const verdictOn = () => env.CHAT_VERDICT_ENABLED === 'true';
  // #503: code-written claim-route card (which cover to claim, or claim versus cash). Off unless exactly 'true'; off is byte-identical to before.
  // #504: or on for a household listed in CHAT_CLAIM_ROUTE_HOUSEHOLDS (comma-separated ids, exact match after trim; unset or empty lists none).
  const claimRouteHouseholds = () => new Set(String(env.CHAT_CLAIM_ROUTE_HOUSEHOLDS ?? '').split(',').map(id => id.trim()).filter(Boolean));
  const claimRouteOn = householdId => env.CHAT_CLAIM_ROUTE_ENABLED === 'true' || (typeof householdId === 'string' && claimRouteHouseholds().has(householdId));
  // EXCL9: code-read Yes / No from one printed wording clause (clause-verdict.js). Needs the verdict switch too. Off unless exactly 'true'; off is byte-identical.
  const bundleOn = () => env.CHAT_BUNDLE_FALLBACK_ENABLED === 'true';
  const clauseVerdictOn = () => env.CHAT_CLAUSE_VERDICT_ENABLED === 'true';
  // dep-contact: the insurer contact card on a Depends answer. Off unless exactly "true"; off, every card is byte-identical to before.
  const dependsContactOn = () => env.CHAT_DEPENDS_CONTACT_ENABLED === 'true' && Boolean(insurerContactLookup);
  // #842: every Depends answer says why it depends and what settles it, and names the held contact by its label. Off unless exactly "true"; off is byte-identical.
  const dependsReasonOn = () => env.CHAT_DEPENDS_REASON_ENABLED === 'true';
  // FS1 T4: owner-reviewed insurer terms overlaid on a holding's facts (reviewed-overlay.js). Off unless exactly "true" and both ports exist; off makes no repository call.
  const reviewedTermsOn = () => env.REVIEWED_TERMS_ENABLED === 'true' && Boolean(reviewedTerms) && Boolean(fssLinks);

  /**
   * dep-contact: a Depends answer's card (verdict depends or partly_covered, same lead) again, now with the insurer's holder phone and e-mail (show_contact actions, the e-mail with a code-built
   * draft). Runs only after the first guard pass released a depends or partly_covered card. The insurer is that of the one holding the card's sources cite (else the
   * only holding in scope); no single holding, no insurer, no holder contact, a lookup error or a lookup past DEPENDS_CONTACT_BUDGET_MS gives null and
   * the first card stands. The card is rebuilt from the same turn input (buildTurnCardDraft is deterministic; a verdict ask never carries a model
   * headline, so guardTurnAnswer's headline retry never applied) and released only through guardAnswerCard, which attaches the values and the draft.
   */
  async function dependsContactCard({ householdId, turnInput, contacts, card, holdingIds, question, lookup = true, reasonBasis = null }) {
    const holdingId = lookup ? dependsHoldingId({ sources: card.sources ?? [], holdingIds }) : null;
    let found = null;
    if (holdingId !== null) {
      let timer;
      try {
        found = await Promise.race([
          insurerContactLookup.forHolding({ householdId, holdingId }),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), DEPENDS_CONTACT_BUDGET_MS); }),
        ]);
      } catch { found = null; } finally { clearTimeout(timer); }
    }
    const held = readDependsContact(found);
    const build = text => {
      const result = guardAnswerCard({ ...buildTurnCardDraft({ ...turnInput, text }), mode: 'text', contacts: { ...contacts, ...(held?.contacts ?? {}) },
        ...(held ? { dependsContact: { phoneId: held.phone?.id ?? null, emailId: held.email?.id ?? null, question, planName: held.planName } } : {}) });
      const shown = held !== null && (result.card.actions ?? []).some(action => action.kind === 'show_contact' && (action.contactId === held.phone?.id || action.contactId === held.email?.id));
      return { result, shown, ok: result.released && result.card.verdict === card.verdict };
    };
    const plain = held ? build(turnInput.text) : null;
    const withContact = plain?.ok && plain.shown ? { card: plain.result.card, released: true, failedChecks: [] } : null;
    if (reasonBasis === null) return withContact;
    // The line names a contact only when the card really shows it. A line the guard refuses is left out; the answer without it stands.
    // Taking the line out must give back the released answer exactly (a claim answer keeps its fixed last line after it).
    const shownIds = new Set((withContact?.card.actions ?? []).map(action => action.contactId));
    const named = withContact ? { phone: shownIds.has(held.phone?.id) ? held.phone : null, email: shownIds.has(held.email?.id) ? held.email : null } : null;
    const line = dependsReasonLine({ text: card.answer, basis: reasonBasis, held: named });
    const reasoned = line ? build(`${turnInput.text}\n\n${line}`) : null;
    return reasoned?.ok && reasoned.result.card.answer !== card.answer && reasoned.result.card.answer.replace(`\n\n${line}`, () => '') === card.answer ? { card: reasoned.result.card, released: true, failedChecks: [] } : withContact;
  }
  // S3: over-cap bill facts and story-focused retrieval. Off unless exactly 'true'; off is byte-identical to before.
  const caseRetrievalOn = () => env.CHAT_CASE_RETRIEVAL_ENABLED === 'true';
  // RW2-T1: one focus part may admit an insurer floor line when it shares a term with the ask sentence. Off unless exactly 'true'; off is byte-identical to before.
  const storyPartFloorOn = () => env.CHAT_STORY_PART_FLOOR_ENABLED === 'true';
  // S7: PED context block on disease and case answers. Off unless exactly 'true'; off is byte-identical to before.
  const pedContextOn = () => env.CHAT_PED_CONTEXT_ENABLED === 'true';
  // Dynamic context clarification: off unless exactly 'true'; off is byte-identical to before.
  const clarifyOn = () => env.CHAT_CLARIFY_ENABLED === 'true';
  // RW2-T7: Indic digits in the processing message read like ASCII digits. Off unless exactly 'true'; off is byte-identical to before.
  const indicDigitsOn = () => env.CHAT_INDIC_DIGITS_ENABLED === 'true';
  // S5: thumbs feedback, answer analytics and the NPS prompt. Off unless exactly 'true'; off is byte-identical to before.
  const feedbackOn = () => env.CHAT_FEEDBACK_ENABLED === 'true';
  const wordingNotReadOn = () => env.CHAT_WORDING_NOT_READ_ENABLED === 'true';
  // AP-D2: tagged model slot labels are fitted to the gateway's 200-character bound. Off unless exactly 'true'; off is byte-identical to before.
  const slotLabelFitOn = () => env.CHAT_SLOT_LABEL_FIT_ENABLED === 'true';
  // #844: a question naming one held policy is answered from it, and a model answer mixing policies without naming them is not served.
  const multiPolicyOn = () => env.CHAT_MULTI_POLICY_ENABLED === 'true';
  // Shared across API machines through `limitStore`; a limiter database failure stays a 503 and fails closed (D11).
  const feedbackLimiter = createSharedWindowLimiter({ limit: feedbackPerMinute, store: limitStore, clock: () => clock().getTime() });
  const npsLimiter = createSharedWindowLimiter({ limit: npsPerMinute, store: limitStore, clock: () => clock().getTime() });

  // The insurer and plan names the person confirmed (policy_profiles, sealed), one line per holding. No model, no passage search; never a UIN.
  async function holdingNameLines({ householdId, holdingIds }) {
    const holdings = [];
    for (const holdingId of holdingIds) { const holding = await holdingRepository.getHolding({ householdId, holdingId }); if (holding) holdings.push(holding); }
    const names = await holdingRepository.confirmedNames({ householdId, holdings });
    const lines = [];
    for (const holding of holdings) {
      const named = names.get(holding.id);
      if (named?.insurerName || named?.productName) lines.push(`${CONFIRMED_PLAN_LINE}${[named.insurerName, named.productName].filter(Boolean).join(' - ')}.`);
    }
    // FOR LEGAL REVIEW: wording is policy voice, no "you have" (the answer guard reads it as a diagnosis phrase).
    return lines.length > 0 ? lines : ['- The insurer and plan are not confirmed yet. Confirm it on the Add a cover page, then ask again.'];
  }

  // #263 / #679: Map<holdingId, plan tag> for an owner's household-wide turn over two or more linked policies; empty otherwise. The tag is the public
  // catalogue name of the holding's insurer pack, else a neutral letter label: the sealed or typed plan name is never read here. A failed name read
  // leaves every holding with its neutral label.
  async function planTagsOfTurn({ householdId, context }) {
    if (context.mayReadFacts !== true || context.holdingIds.length < 2) return new Map();
    let names = new Map();
    try { names = await insurerWording?.planNamesFor?.({ householdId, holdingIds: context.holdingIds }) ?? new Map(); } catch { names = new Map(); }
    return planTagsFor({
      holdingIds: context.holdingIds, productNames: new Map([...names].map(([id, entry]) => [id, entry.productName])),
      gateUnchanged: name => gateText(name, { knownIdentifiers: [] }).text === name,
    });
  }

  // The facts, conflicts and holdings in scope of a thread.
  function holdingsAwaitingConfirmation(householdId) {
    return database.many(`SELECT holding.id FROM policy_holdings holding LEFT JOIN policy_profiles profile ON profile.id = holding.policy_profile_id AND profile.household_id = holding.household_id
      WHERE holding.household_id = ? AND holding.status IN ('uploaded', 'insurer_pending', 'product_reported') AND profile.confirmed_at IS NULL
      ORDER BY holding.created_at, holding.id LIMIT ?`, [householdId, MAX_HOLDINGS]);
  }

  async function gatherContext({ householdId, thread, mayReadFacts }) {
    const holdingRows = thread.holdingId ? [{ id: thread.holdingId }]
      : await database.many(`SELECT id FROM policy_holdings WHERE household_id = ? AND status IN ('parsed', 'conflicts', 'ready') ORDER BY created_at, id LIMIT ?`, [householdId, MAX_HOLDINGS]);
    const facts = [];
    const conflicts = [];
    const documents = [];
    const places = new Map();
    const droppedKeys = new Set();
    for (const { id: holdingId } of holdingRows) {
      // Audit F7: holding facts and conflicts are owner-only (holding-facts-routes.js); a non-owner member gets neither here.
      if (!mayReadFacts) {
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (holding?.documentId) documents.push({ holdingId, documentId: holding.documentId, own: true });
        continue;
      }
      const rows = await holdingRepository.currentMemory({ householdId, holdingId });
      // Own-document readings still unverified are served too, with their status kept (never presented as confirmed).
      const insurerPlaces = insurerFactPlaces(rows);
      for (const fact of resolvedConfirmedFacts(rows, { includeUnverified: true })) {
        // An unchecked insurer fact is served (and cited) only with its insurer page and quote; with no quote it is not cited at all.
        if (fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified') {
          const place = insurerPlaces.get(fact.sourceIds[0]);
          const type = getPolicyFactKey(fact.factKey)?.type;
          if (!place?.quote) continue;
          if (!quoteHoldsValue(type, fact.value, place.quote)) {
            // T3.8d: the stored quote is a cut prefix of the clause; repair it from the insurer pack, else the fact is not served (fail closed).
            let repaired = null;
            try { repaired = await insurerWording?.quoteWithValue?.({ householdId, holdingId, quote: place.quote, page: place.page, holds: sentence => quoteHoldsValue(type, fact.value, sentence) }) ?? null; } catch { repaired = null; }
            if (!repaired) continue;
            insurerPlaces.set(fact.sourceIds[0], { ...place, page: repaired.page, quote: repaired.quote });
          }
        }
        facts.push({ ...fact, holdingId });
      }
      for (const [id, place] of await holdingRepository.ownFactSources({ householdId, rows })) places.set(id, place);
      for (const [id, place] of insurerPlaces) places.set(id, place);
      // a8 base fix C1: an unconfirmed own-schedule yes/no cover reading whose printed cell is not exactly "<label>: <one closed value>" (bool-cell.js:
      // "Maternity cover: Nil waiting period", "Covered as an optional add-on, not opted", "Yes / No") keeps no value: it is served as "not clear on the
      // schedule" (fact-format.js), so no Yes, No or yes/no line comes from it and a verdict question gets Depends. Only the cover keys of BOOL_COVER_STEMS
      // are judged; other bool keys (addons_section_read, declarations) are untouched. A reading with no stored quote keeps today's path (the verdict
      // tier gate already refuses it). A confirmed reading is the person's own and is kept as it is. `read` keeps the model's reading only so two holdings
      // that were read differently still count as a clash (fact-verdict.js clashing); no formatter or rule reads it as a value.
      for (let index = 0; index < facts.length; index += 1) {
        const fact = facts[index];
        const quote = places.get(fact.sourceIds?.[0])?.quote;
        if (fact.holdingId === holdingId && fact.sourceTier === 'own_pdf' && fact.status === 'extracted_unverified' && BOOL_COVER_STEMS[fact.factKey]
          && typeof quote === 'string' && quote.trim() !== '' && boolCellReading(fact.factKey, quote) === null) facts[index] = { ...fact, value: { unclear: true, read: fact.value?.value ?? null } };
      }
      // One read of the open conflicts per holding: the reviewed-terms overlay needs their keys, and the choices loop below reuses the same result.
      const pendingConflicts = await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true });
      if (reviewedTermsOn()) {
        // The version is the one the holding's FSS handoff matched, in this household only (same rule as fss-reference-facts.js linkedVersion); no link, nothing served.
        // A failing link or terms read skips the overlay for this holding: chat answers from the base facts, never fails because of reviewed terms.
        try {
          const link = await fssLinks.linkFor(holdingId);
          const versionId = link && link.householdId === householdId && link.versionId ? link.versionId : null;
          if (versionId) {
            const reviewed = await reviewedTerms.listCurrent({ versionId });
            const overlaid = overlayReviewedTerms({ facts, reviewed, holdingId, conflictKeys: new Set(pendingConflicts.map(conflict => conflict.factKey)) });
            facts.length = 0;
            facts.push(...overlaid.facts);
            for (const [id, place] of overlaid.places) places.set(id, place);
          }
        } catch { /* base facts stay as they are */ }
      }
      // Rows read but not served (scoped, conflicting, unquoted or withheld): the bundle answer must not speak on their keys.
      const servedKeys = new Set(facts.filter(fact => fact.holdingId === holdingId).map(fact => fact.factKey));
      for (const row of rows) if (row.scopeKey !== '' || !servedKeys.has(row.factKey)) droppedKeys.add(row.factKey);
      // T3.6c: each open conflict also carries the owner's choices (one per reading), built from rows already loaded above (no new query).
      // chosenFactId on the resolve route is the candidate row id; a reading with several alternative values needs alternativeIndex, which the
      // card does not carry, so such a reading is left out and a conflict with fewer than two tappable readings offers no choices.
      for (const conflict of pendingConflicts) {
        const entry = getPolicyFactKey(conflict.factKey);
        const choices = [];
        for (const id of conflict.candidateFactIds) {
          const row = rows.find(item => item.id === id);
          if (!row || !entry) continue;
          const value = row.status === 'conflicting' ? (row.alternatives.length === 1 ? row.alternatives[0] : null) : row.value;
          const valueText = value === null ? '' : formatFactValue(entry.type, value);
          if (!valueText) continue;
          const source = factSourceName({ sourceTier: row.tier, status: row.status });
          const page = places.get(id)?.page;
          choices.push({ conflictId: conflict.id, factId: id, label: (source ? `${valueText} (${source})` : valueText).slice(0, ANSWER_CARD_LIMITS.label), page: Number.isInteger(page) && page >= 1 ? page : null });
        }
        conflicts.push({ id: conflict.id, factKey: conflict.factKey, holdingId, choices: choices.length >= 2 ? choices.slice(0, ANSWER_CARD_LIMITS.choices) : [] });
      }
      const holding = await holdingRepository.getHolding({ householdId, holdingId });
      if (holding?.documentId) documents.push({ holdingId, documentId: holding.documentId, own: true });
      // Documents linked to the holding (its wording, endorsements) are searched too.
      for (const linked of await holdingRepository.linkedDocuments({ householdId, holdingId })) documents.push({ holdingId, documentId: linked.documentId, own: false });
    }
    // A holding whose plan the person has not confirmed yet has no facts in scope: chat says so instead of searching passages (a heading is not an answer).
    // A plan the owner already confirmed is not awaiting: the holding stays product_reported until the insurer pack lands, and that window is the
    // chat sync point's (wordingPending), never "confirm your plan" (2026-11-24 V08 run: the early question got the confirm-plan text, then the guard's card).
    const awaiting = mayReadFacts && (await holdingsAwaitingConfirmation(householdId)).some(row => !thread.holdingId || row.id === thread.holdingId);
    return { holdingIds: holdingRows.map(row => row.id), facts, conflicts, documents, places, awaiting, mayReadFacts, droppedKeys: [...droppedKeys] };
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

  // T3.5: the pointer that lets the app open the caller's own PDF at a source's page. Without a resolver every view is null.
  // Own sources point at their own document; insurer-tier sources only when the quote is found in the holding's linked wording document.
  // S8: one resolver per turn (sourceView.forTurn) so a PDF cited by several sources is read and decrypted once. AsyncLocalStorage carries it to
  // ownView/insurerView without threading a parameter through every answer path; outside a turn the plain resolver is used.
  const turnSourceView = new AsyncLocalStorage();
  const viewResolver = () => turnSourceView.getStore() ?? sourceView;
  const ownView = (householdId, documentId, page) => (sourceView && documentId ? viewResolver().ownDocument({ householdId, documentId, page }) : null);
  const insurerView = (householdId, holdingIds, quote, page) => (sourceView ? viewResolver().insurerQuote({ householdId, holdingIds, quote, page }) : null);

  // Audit F5 + owner scope: a wording answer names the policy document and page it rests on. Pages come from policy_clauses; a stored passage
  // knows its clause only by hash (memory-service.js), so the hash is matched here. Ids shown are document ids, never text.
  async function wordingSources({ householdId, passageList, clauseList, documents = [], holdingIds = [] }) {
    const out = [];
    const seen = new Set();
    let holdingByDocument = null;
    const holdingOfDocument = documentId => holdingByDocument.get(documentId);
    const pending = [];
    const push = (documentId, page, ref, blockIndex = null, documentKind = null) => { const key = `${documentId}|${page}|${ref}`; if (documentId && !seen.has(key)) { seen.add(key); const source = { kind: 'wording', document_id: documentId, page, ref, ...(Number.isInteger(blockIndex) ? { block_index: blockIndex } : {}), ...(documentKind === 'policy_schedule' ? { document_kind: 'policy_schedule' } : {}) }; out.push(source); pending.push(source); } };
    for (const clause of clauseList) push(clause.documentId, clause.page, `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`, clause.blockIndex, clause.documentKind);
    const byDocument = new Map();
    for (const passage of passageList.filter(item => item.scope === 'own_pdf' && item.sourceDocumentId)) {
      if (!byDocument.has(passage.sourceDocumentId)) {
        const rows = await database.many(`SELECT id, page FROM policy_clauses WHERE household_id = ? AND document_id = ?`, [householdId, passage.sourceDocumentId]);
        byDocument.set(passage.sourceDocumentId, new Map(rows.map(row => [`clause:${createHash('sha256').update(row.id).digest('hex').slice(0, 32)}`, row.page ?? null])));
      }
      push(passage.sourceDocumentId, byDocument.get(passage.sourceDocumentId).get(passage.sourceRef) ?? null, passage.sourceRef);
    }
    holdingByDocument = await holdingsOfWordingDocuments({ database, householdId, citedDocumentIds: pending.map(source => source.document_id), documents, holdingIds });
    for (const source of pending) source.holding_id = holdingOfDocument(source.document_id);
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

  // One small model call that rewrites the question in plain English and names the sources that could answer it. The question goes
  // through the household privacy gate like an answer turn; the output is validated by the gateway and again by readRoute. Any failure
  // (flag off, no grant, busy, refusal, bad shape) returns null and the keyword path runs unchanged.
  async function routeQuestion({ householdId, adultId, message, startedAt, signal, membersLoaded = true }) {
    if (!gateway?.enabled || !gateway.callRouted || !membersLoaded) return null;
    try {
      let memoLoad;
      const gated = (await gateTextForHousehold(message, { householdId, loadKnownIdentifiers: () => (memoLoad ??= loadKnownIdentifiers(householdId)) })).gated;
      const input = sealModelInput('intent_classify', { payload: { text: gated, intents: [...CHAT_INTENTS] } });
      const budgetSignal = AbortSignal.timeout(ROUTER_BUDGET_MS);
      const callSignal = signal ? AbortSignal.any([signal, budgetSignal]) : budgetSignal;
      let result;
      try {
        result = await gateway.callRouted({ task: 'intent_classify', input, householdId, signal: callSignal, authorize: chatAuthorizer({ householdId, adultId }) });
      } catch (error) {
        // Only the router's own budget turns into ROUTER_TIMEOUT; a turn abort keeps its own error, whatever the gateway rethrew.
        if (budgetSignal.aborted && !signal?.aborted) { const timeout = new Error('router budget exceeded'); timeout.code = 'ROUTER_TIMEOUT'; throw timeout; }
        throw error;
      }
      if (result.metadata.calls === 0) return null;
      return readRoute(result.output);
    } catch (error) {
      try { onEvent?.({ event: 'chat_router_failed', code: /^[A-Za-z][A-Za-z0-9_]{2,63}$/.test(error?.code ?? '') ? error.code : 'ROUTER_FAILED', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      return null;
    }
  }

  // Dynamic context clarification over privacy-gated inputs when policy documents alone did not resolve an ambiguous question.
  async function clarifyQuestion({ householdId, adultId, message, history, context, passages, pedContext, members, startedAt, signal, deadlineAt, membersLoaded = true }) {
    if (!clarifyOn() || !gateway?.enabled || !membersLoaded) return null;
    const remaining = typeof deadlineAt === 'number' ? deadlineAt - Date.now() : CLARIFY_BUDGET_MS;
    if (remaining < 4000) return null;
    let memoLoad;
    const loader = () => (memoLoad ??= loadKnownIdentifiers(householdId));
    const tokenScope = createChatTokenScope();
    let question;
    try {
      question = await gateTextForHousehold(message, { householdId, loadKnownIdentifiers: loader, tokenScope });
    } catch (error) {
      if (['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED'].includes(error?.code)) return null;
      throw error;
    }
    const unread = hasUnreadHoldings(await loader());
    const historyGated = [];
    for (const turn of (history ?? []).slice(-8)) {
      try {
        historyGated.push({ role: turn.role, text: (await gateTextForHousehold(modelHistoryText(turn, unread), { householdId, loadKnownIdentifiers: loader, tokenScope })).gated });
      } catch { /* a turn the gate refuses is omitted */ }
    }
    const rawHints = [];
    if (pedContext?.lines?.length > 0) {
      for (const line of pedContext.lines) {
        const tokenised = resolveMembers(String(line.text ?? ''), members).tokenised.replace(/\s+/g, ' ').trim().slice(0, 260);
        if (tokenised) rawHints.push({ kind: 'gated', text: tokenised, documentText: true });
      }
    }
    for (const passage of (passages ?? []).slice(0, 5)) {
      if (passage.unredacted) {
        const snippet = String(passage.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (snippet) rawHints.push({ kind: 'gated', text: snippet, documentText: passage.scope !== 'ida_wording' && passage.scope !== 'digest_insurer' });
      } else {
        if (unread && !STORED_NON_DOCUMENT_SCOPES.has(passage.scope)) continue;
        const snippet = String(passage.text ?? '').replace(/\{\{([A-Z][A-Z_]*_\d+)\}\}/g, '{{PASSAGE_$1}}').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (snippet) rawHints.push({ kind: 'regate', text: snippet });
      }
    }
    const factLabels = [...new Set((context?.facts ?? []).map(fact => fact.entry?.label).filter(Boolean))];
    if (factLabels.length > 0) {
      const summary = `Policy schedule facts on file: ${factLabels.join(', ')}`.slice(0, 260);
      rawHints.push({ kind: 'gated', text: summary });
    }
    const contextHints = [];
    for (const item of rawHints.slice(0, CHAT_CLARIFY_CONTEXT_HINTS_MAX)) {
      try {
        const gated = item.kind === 'regate'
          ? gateText(item.text, { regate: true, knownIdentifiers: await loader(), bareNames: true })
          : (await gateTextForHousehold(item.text, { householdId, loadKnownIdentifiers: loader, tokenScope, documentText: item.documentText === true })).gated;
        if (!gated?.text || gated.text.length > CHAT_CLARIFY_CONTEXT_HINT_MAX) continue;
        const hint_id = `hint_${createHash('sha256').update(`clarify-hint:${contextHints.length}`).digest('hex').slice(0, 24)}`;
        contextHints.push({ hint_id, text: gated });
      } catch { /* a hint the gate refuses is omitted */ }
    }
    const input = sealModelInput(CHAT_CLARIFY_TASK, { payload: { question: question.gated, history: historyGated, context_hints: contextHints } });
    const budgetMs = typeof deadlineAt === 'number' ? Math.min(CLARIFY_BUDGET_MS, Math.max(1, deadlineAt - Date.now())) : CLARIFY_BUDGET_MS;
    const budgetController = new AbortController();
    const timer = setTimeout(() => budgetController.abort(coded('CLARIFY_TIMEOUT', 'Clarify budget exceeded.', 504)), budgetMs);
    timer.unref?.();
    const callSignal = signal ? AbortSignal.any([signal, budgetController.signal]) : budgetController.signal;
    const authorize = chatAuthorizer({ householdId, adultId });
    let result;
    try {
      const callPromise = gateway.callRouted
        ? gateway.callRouted({ task: CHAT_CLARIFY_TASK, input, householdId, signal: callSignal, authorize })
        : (async () => {
          const authorization = await authorize('anthropic');
          if (!authorization) return null;
          return { ...(await gateway.call({ task: CHAT_CLARIFY_TASK, input, householdId, signal: callSignal })), authorization };
        })();
      callPromise.catch(() => {});
      result = await Promise.race([
        callPromise,
        new Promise((_, reject) => {
          budgetController.signal.addEventListener('abort', () => reject(budgetController.signal.reason), { once: true });
        }),
      ]);
    } catch (error) {
      const code = budgetController.signal.aborted && !signal?.aborted
        ? 'CLARIFY_TIMEOUT'
        : (typeof error?.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{2,63}$/.test(error.code) ? error.code : 'CLARIFY_FAILED');
      try { onEvent?.({ event: 'chat_clarify_failed', code, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      return null;
    } finally {
      clearTimeout(timer);
    }
    if (!result || (result.metadata?.calls ?? 0) === 0 || result.output?.status !== 'extracted_unverified') {
      if (result?.output?.status === 'unknown') {
        try { onEvent?.({ event: 'chat_clarify_failed', code: 'CLARIFY_UNKNOWN', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      }
      return null;
    }
    const rehydrate = value => question.rehydrate(value);
    const rehydratedIntro = rehydrate(result.output.intro);
    const rehydratedQuestions = result.output.questions.map(q => ({
      id: q.id,
      header: rehydrate(q.header),
      prompt: rehydrate(q.prompt),
      multiSelect: q.multi_select,
      options: q.options.map(opt => ({
        label: rehydrate(opt.label),
        description: rehydrate(opt.description),
      })),
    }));
    const allRehydrated = [
      rehydratedIntro,
      ...rehydratedQuestions.flatMap(q => [q.header, q.prompt, ...q.options.flatMap(o => [o.label, o.description])]),
    ];
    if (hasUnresolvedPlaceholder(allRehydrated.join(''), { tokenScope }) || hasUnresolvedPlaceholder(allRehydrated.join('\n'), { tokenScope })) {
      try { onEvent?.({ event: 'chat_clarify_failed', code: 'PLACEHOLDER_UNRESOLVED', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      return null;
    }
    const clarifications = {
      intro: scrubMemberPlaceholders(rehydratedIntro),
      questions: rehydratedQuestions.map(q => ({
        id: q.id,
        header: scrubMemberPlaceholders(q.header),
        prompt: scrubMemberPlaceholders(q.prompt),
        multiSelect: q.multiSelect,
        options: q.options.map(opt => ({
          label: scrubMemberPlaceholders(opt.label),
          description: scrubMemberPlaceholders(opt.description),
        })),
      })),
    };
    if (!isValidClarifications(clarifications)) {
      try { onEvent?.({ event: 'chat_clarify_failed', code: 'CLARIFY_INVALID_SHAPE', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
      return null;
    }
    return {
      clarifications,
      hintCount: contextHints.length,
      usage: {
        tokensIn: result.metadata?.inputTokens ?? 0,
        tokensOut: result.metadata?.outputTokens ?? 0,
        costUsd: result.metadata?.costUsd ?? 0,
      },
    };
  }

  // Words a short answer over redacted facts. Resolves { text, factsUsed, meta } or null (use the deterministic answer).
  async function modelAnswer({ householdId, adultId, message, history, context, relevant, plan, passages, startedAt, signal, deadlineAt = null, membersLoaded = true }) {
    if (!gateway?.enabled || !membersLoaded) return null;
    let memoLoad;
    const loader = () => (memoLoad ??= loadKnownIdentifiers(householdId));
    // T2c: the question and every slot of this turn share one token numbering, so a slot's token never reuses an index the question
    // minted for another value. Only the question's own PERSON tokens are ever rehydrated (question.rehydrate below).
    const tokenScope = createChatTokenScope();
    let question;
    try { question = await gateTextForHousehold(message, { householdId, loadKnownIdentifiers: loader, tokenScope }); } catch (error) {
      if (['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED'].includes(error?.code)) return null;
      throw error;
    }
    // #263: with two or more linked policies in an owner's household-wide turn, each slot label names the policy it came from. The name is the public
    // catalogue name of the holding's insurer pack, else a neutral letter label: the sealed or typed plan name is never read here. A non-owner turn and a
    // single holding get no tag, so their prompt is unchanged. A failed name read leaves every holding with its neutral label.
    const tags = await planTagsOfTurn({ householdId, context });
    const tagOf = ({ fact = null, passage = null } = {}) => planTagSuffix(tags, slotHoldingIds({ fact, passage, documents: context.documents }));
    const aliasToFact = new Map();
    // T3.7b: the printed text, document and page behind each slot, so a model evidence span can become a display quote (evidence-span.js).
    const spanCandidates = new Map();
    const slots = [];
    const addSlot = async ({ id, label, value, fact = null, checkFactIds = null }) => {
      const key = alias(householdId, id);
      aliasToFact.set(key, { fact, checkFactIds, text: value });
      slots.push({ fact_id: key, label: gateText(label, { knownIdentifiers: [] }), value: (await gateTextForHousehold(value, { householdId, loadKnownIdentifiers: loader, tokenScope })).gated });
    };
    // WHY: a holding with no printed member may still print a dependent the gate cannot know, so text read from the household's own document
    // (text facts, stored own_pdf chunks) is not sent; typed facts (money, days, dates) carry no name and stay.
    const unread = hasUnreadHoldings(await loader());
    for (const fact of relevant.slice(0, MAX_FACTS_TO_MODEL)) {
      if (unread && fact.entry.type === 'text') continue;
      const value = formatFactValue(fact.entry.type, fact.value);
      // The model is told, in the label, that a reading from the household's own document is not confirmed.
      if (value !== null) {
        const factBaseLabel = modelSlotSuffix(fact) ? `${fact.entry.label} ${modelSlotSuffix(fact)}` : fact.entry.label;
        const factTag = tagOf({ fact });
        await addSlot({ id: fact.sourceIds[0], label: slotLabelFitOn() ? fitSlotLabel(factBaseLabel, factTag) : `${factBaseLabel}${factTag}`, value, fact });
        const place = context.places.get(fact.sourceIds[0]);
        // A member's PED end date is answered by code (T3.2); a model span never sources it.
        if (place?.quote) spanCandidates.set(alias(householdId, fact.sourceIds[0]), { printedText: place.quote, documentId: place.documentId ?? null, page: place.page ?? null, excluded: /member/i.test(fact.factKey) && /ped/i.test(fact.factKey) });
      }
    }
    for (const check of plan?.checks ?? []) await addSlot({ id: `check:${check.id}`, label: 'Planning check (computed)', value: check.detail, checkFactIds: check.factIds });
    for (const passage of passages) {
      const key = alias(householdId, passage.id);
      if (passage.unredacted) {
        // A clause window read straight from the OCR text was never redacted: it goes through the household gate (names, contacts and
        // the household's known identifiers are tokenised); a window the gate refuses is not sent.
        let gated;
        try { gated = (await gateTextForHousehold(passage.text, { householdId, loadKnownIdentifiers: loader, tokenScope, documentText: passage.scope !== 'ida_wording' && passage.scope !== 'digest_insurer' })).gated; } catch (error) {
          if (['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED'].includes(error?.code)) continue;
          throw error;
        }
        aliasToFact.set(key, { chunkId: passage.id, text: passage.text });
        spanCandidates.set(key, passage.digestLine
          ? { printedText: passage.digestLine.quote, documentId: passage.digestLine.documentId ?? null, page: passage.digestLine.page ?? null }
          : { printedText: passage.text, documentId: passage.sourceDocumentId ?? null, page: null });
        const baseLabel = passage.scope === 'ida_wording' ? (passage.line?.conditional ? INSURER_CONDITIONAL_MODEL_LABEL : INSURER_MODEL_LABEL) : passage.scope === 'digest_insurer' ? DIGEST_INSURER_MODEL_LABEL : passage.scope === 'digest_own' ? DIGEST_OWN_MODEL_LABEL : 'Policy passage';
        const passageTag = tagOf({ passage });
        slots.push({ fact_id: key, label: gateText(slotLabelFitOn() ? fitSlotLabel(baseLabel, passageTag) : `${baseLabel}${passageTag}`, { knownIdentifiers: [] }), value: gated });
        continue;
      }
      if (unread && !STORED_NON_DOCUMENT_SCOPES.has(passage.scope)) continue;
      // Chunks embedded under gate v16 may still hold printed names; masking them again at read closes that without a migration.
      // Stored passages were redacted at write time; their tokens are renamed so they never rehydrate as this question's people.
      const text = passage.text.replace(/\{\{([A-Z][A-Z_]*_\d+)\}\}/g, '{{PASSAGE_$1}}');
      aliasToFact.set(key, { chunkId: passage.id, text: passage.text });
      const ownPassageTag = tagOf({ passage });
      slots.push({ fact_id: key, label: gateText(slotLabelFitOn() ? fitSlotLabel('Policy passage', ownPassageTag) : `Policy passage${ownPassageTag}`, { knownIdentifiers: [] }), value: gateText(text, { regate: true, knownIdentifiers: await loader(), bareNames: true }) });
    }
    const historyGated = [];
    for (const turn of history) {
      try { historyGated.push({ role: turn.role, text: (await gateTextForHousehold(modelHistoryText(turn, unread), { householdId, loadKnownIdentifiers: loader, tokenScope })).gated }); } catch { /* a turn the gate refuses is left out */ }
    }
    const input = sealModelInput('chat_answer', { payload: { question: question.gated, history: historyGated, facts: slots } });
    const redactedPromptHash = sha256(JSON.stringify({ q: question.gated.text, h: historyGated.map(turn => turn.text.text), f: slots.map(slot => [slot.fact_id, slot.label.text, slot.value.text]) }));
    let result;
    // Every authorize that yields a grant is followed by one dispatch (first attempt, failover or the one retry), so this counts the attempts exactly,
    // including those of a call that ends in a typed failure (the gateway reports no count for those).
    let attempts = 0;
    const authorizeFor = chatAuthorizer({ householdId, adultId });
    const authorize = async provider => { const grant = await authorizeFor(provider); if (grant) attempts += 1; return grant; };
    // T3.8e: keep MODEL_ANSWER_RESERVE_MS of the turn for the code answer. Too little time left: no call at all.
    const hasDeadline = typeof deadlineAt === 'number';
    const callDeadlineAt = hasDeadline ? deadlineAt - MODEL_ANSWER_RESERVE_MS : null;
    if (hasDeadline && callDeadlineAt - Date.now() <= 0) return { failed: 'provider_failure', errorClass: 'timeout', calls: 0 };
    const budgetSignal = hasDeadline ? AbortSignal.timeout(Math.max(0, callDeadlineAt - Date.now())) : null;
    const callSignal = budgetSignal ? (signal ? AbortSignal.any([signal, budgetSignal]) : budgetSignal) : signal;
    const onAttemptError = ({ attempt, errorClass, errorCode, schemaField, willRetry }) => {
      if (!willRetry) return;
      try { onEvent?.({ event: 'chat_model_failed', code: errorCode ?? errorClass, ...(schemaField ? { schemaField } : {}), attempt, retried: true, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
    };
    try {
      if (gateway.callRouted) result = await gateway.callRouted({ task: 'chat_answer', input, householdId, signal: callSignal, authorize, retryTransient: true, retrySchema: true, deadlineAt: callDeadlineAt, onAttemptError });
      else {
        // A gateway without a failover chain (a test fixture): one call, still under the anthropic grant.
        const authorization = await authorize('anthropic');
        if (!authorization) return { failed: 'consent_required', calls: 0, errorClass: 'consent_required' };
        result = { ...(await gateway.call({ task: 'chat_answer', input, householdId, signal: callSignal })), authorization };
      }
    } catch (error) {
      // The call's own budget fired and the turn did not: serve the code answer, whatever the gateway threw (it may rethrow a raw abort without a code).
      if (budgetSignal?.aborted && !signal?.aborted) return { failed: 'provider_failure', errorClass: 'timeout', calls: Math.max(attempts, 1) };
      // A refused budget or consent stopped before any dispatch; a provider_failure ran at least one attempt (retries and failover included).
      if (error?.code) return { failed: error.code, errorClass: failureClass(error), ...(PROVIDER_ERROR_CODES.includes(error.errorCode) ? { errorCode: error.errorCode } : {}), ...(CHAT_SCHEMA_FIELDS.includes(error.schemaField) ? { schemaField: error.schemaField } : {}), calls: ['budget_refused', 'CONSENT_REQUIRED', 'consent_required'].includes(error.code) ? 0 : error.code === 'provider_failure' ? Math.max(attempts, 1) : attempts };
      throw error;
    }
    const calls = result.metadata.calls === 0 ? 0 : Math.max(result.metadata.calls ?? 0, attempts);
    // One event per repair: the gateway joins several with '+' ('evidence_bounds+answer_sentences').
    for (const schemaField of String(result.metadata.outputRepair ?? '').split('+').filter(field => CHAT_SCHEMA_FIELDS.includes(field))) {
      try { onEvent?.({ event: 'chat_answer_repaired', schemaField }); } catch { /* logging never breaks a turn */ }
    }
    const usage = { provider: result.metadata.provider, model: result.metadata.model, tokensIn: result.metadata.inputTokens, tokensOut: result.metadata.outputTokens, costUsd: result.metadata.costUsd, latencyMs: Date.now() - startedAt };
    // A call that ran and was refused still cost tokens: `meta` rides on the failure so the stored turn can carry the cost (digest path only reads it).
    if (calls === 0 || result.output.status !== 'extracted_unverified') return { failed: result.metadata.unavailableReason ?? 'model_unknown', ...(failureClass({ code: result.metadata.unavailableReason }) ? { errorClass: failureClass({ code: result.metadata.unavailableReason }) } : {}), calls, ...(calls > 0 ? { meta: usage } : {}) };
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
    // Quote marks around a number are removed before the number check and styling: code only drops characters, never a digit.
    // Unquoting runs on the model's own text, before rehydration, so a restored value holding a quote cannot change the pairing.
    const answerText = question.rehydrate(unquoteNumbers(result.output.answer));
    // T2c release check: a token the question did not mint (a slot's person, an identifier, a stored passage's token) is still a
    // placeholder after rehydrate. The model answer fails closed and the deterministic answer stands; a raw token is never shown.
    const headlineText = question.rehydrate(unquoteNumbers(result.output.headline));
    // Headline and answer are checked joined (with and without a break), so a token split across the two is still caught.
    const released = [`${headlineText ?? ''}${answerText ?? ''}`, `${headlineText ?? ''}\n${answerText ?? ''}`];
    if (released.some(text => hasUnresolvedPlaceholder(text, { tokenScope }))) return { failed: 'placeholder_unresolved', calls, meta: usage };
    if (!numbersSupported(answerText, allowed)) return { failed: 'numbers_unverified', calls, meta: usage };
    // Short form: two sentences, 280 characters, and "(policy wording, page N)." when an insurer line is cited. Numbers are re-checked on the styled text.
    const pageRef = pageRefFor(usedChunks, passages.filter(item => item.line).map(item => ({ id: item.id, page: item.line.page, text: item.text })), answerText);
    const plain = styleAnswer(answerText, { pageRef: null });
    let finalText = answerText;
    if (numbersSupported(plain, allowed)) finalText = pageRef ? styleAnswer(answerText, { pageRef }) : plain;
    const evidenceQuotes = await resolveEvidenceSpans({
      evidence: result.output.evidence, candidates: spanCandidates, focus: insurerQuoteFocus(message),
      resolveView: (documentId, page) => ownView(householdId, documentId, page),
    });
    // N10: the model headline rides along (callers drop it when code frames the text around insurer wording, so headline and text never disagree); chat-answer-card.js shows it only when its numbers are grounded, else the first sentence stands.
    const headline = scrubMemberPlaceholders(headlineText);
    return { text: finalText, headline, usedFacts, usedChunks, evidenceQuotes: new Map(evidenceQuotes.map(item => [item.factId, item])), redactedPromptHash, grantId: result.authorization?.grantId ?? null, calls, meta: usage };
  }

  // The closed class of a failed model call for the answer event: a B4 provider class, or the refusal that stopped it. Never message text.
  const failureClass = error => (error?.code === 'budget_refused' ? 'budget_refused' : ['consent_required', 'CONSENT_REQUIRED'].includes(error?.code) ? 'consent_required' : PROVIDER_ERROR_CLASSES.includes(error?.errorClass) ? error.errorClass : undefined);
  // Model calls that really ran (modelAnswer counts them; null means the model was never reached). Counts for the meta event only.
  const modelCalls = result => result?.calls ?? 0;
  // The reason a failed digest call gives chat, from the closed set the meta event allows.
  const DIGEST_FAIL_REASONS = new Map([['numbers_unverified', 'numbers_unverified'], ['placeholder_unresolved', 'placeholder_unresolved'], ['budget_refused', 'budget_refused'], ['provider_failure', 'provider_failure'], ['consent_required', 'consent_required'], ['CONSENT_REQUIRED', 'consent_required']]);

  // W2 spec D3 to D6. One model call over the selected digest lines (labelled, gated, numbers re-checked in modelAnswer). Accepted only when the
  // model answered, cited a digest line or fact, did not rest on nothing, and the guard releases the card; the card's evidence is the verbatim quote of
  // each cited line (never the statement), with the tier explicit. Anything else returns { served: null, reason } and chat takes today's path.
  async function answerFromDigest({ householdId, adultId, message, history, context, relevant, plan, lines, startedAt, signal, deadlineAt, membersLoaded = true, holdingTags = new Map(), narrowed = false }) {
    const sha = value => createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 32);
    const passages = lines.map(line => ({
      id: `digest:${line.id}`, text: `${line.statement} Quote: "${line.quote}"`, scope: line.source === 'own_pdf' ? 'digest_own' : 'digest_insurer', unredacted: true, digestLine: line,
      ...(line.source === 'own_pdf' ? {} : { line: { page: line.page } }),
    }));
    const sentIds = passages.map(item => item.id);
    const model = await modelAnswer({ householdId, adultId, message, history, context, relevant, plan, passages, startedAt, signal, deadlineAt, membersLoaded });
    const calls = modelCalls(model);
    const spent = model?.meta ?? null;
    if (!model || model.failed) return { served: null, reason: DIGEST_FAIL_REASONS.get(model?.failed) ?? 'unknown', calls, sentIds, spent, errorClass: model?.errorClass, errorCode: model?.errorCode };
    const cited = passages.filter(item => model.usedChunks.includes(item.id));
    const citesInsurer = cited.some(item => item.scope === 'digest_insurer');
    const citesOwn = cited.some(item => item.scope === 'digest_own') || model.usedFacts.length > 0;
    if (restsOnNothing({ citesInsurer, citesOwn, text: model.text })) return { served: null, reason: 'rests_on_nothing', calls, sentIds, spent };
    if (multiPolicyOn() && !narrowed && holdingTags.size >= 2) {
      const citedHoldingIds = new Set([...model.usedFacts.flatMap(fact => slotHoldingIds({ fact })), ...cited.flatMap(passage => slotHoldingIds({ passage }))]);
      if (citesPoliciesWithoutNamingThem({ citedHoldingIds, holdingTags, text: model.text })) {
        try { onEvent?.({ event: 'chat_answer_dropped', checks: ['holding_scope'] }); } catch { /* logging never breaks a turn */ }
        return { served: null, reason: 'guard', calls, sentIds, spent };
      }
    }
    // Code frames an answer that rests on the insurer's wording; only own lines or facts give no insurer framing.
    let text = citesInsurer ? insurerModelAnswer(model.text, { withOwn: citesOwn }) : model.text;
    // A cited own line that is a reading of a stored fact (of:<row id>) shows as that fact; the rest show as wording or insurer wording.
    const usedFacts = [...model.usedFacts];
    const sourceOfFact = new Map();
    for (const item of cited.filter(entry => entry.digestLine.source === 'own_pdf')) {
      const rowId = /^of:(.+)$/.exec(String(item.digestLine.sourceRef))?.[1];
      const fact = rowId ? context.facts.find(entry => entry.sourceIds.includes(rowId)) : null;
      if (fact) { if (!usedFacts.includes(fact)) usedFacts.push(fact); if (!sourceOfFact.has(fact)) sourceOfFact.set(fact, item.id); }
    }
    const sources = [];
    for (const fact of usedFacts) {
      const place = context.places.get(fact.sourceIds[0]);
      if (place?.documentId) sources.push({ kind: 'fact', fact_id: fact.sourceIds[0], fact_key: fact.factKey, status: fact.status, document_id: place.documentId, page: place.page, quote: spanQuoteFor(model, householdId, fact)?.quote || place.quote, holding_id: fact.holdingId, ...(sourceOfFact.has(fact) ? { source_id: sourceOfFact.get(fact) } : {}) });
    }
    const shownAsFact = new Set(sourceOfFact.values());
    for (const item of cited) {
      const line = item.digestLine;
      if (shownAsFact.has(item.id)) continue;
      if (line.source === 'own_pdf') sources.push({ kind: 'wording', source_id: item.id, ...(line.documentId ? { document_id: line.documentId } : {}), page: line.page, quote: line.quote, ref: `clause:${sha(line.sourceRef)}`, holding_id: line.holdingId });
      else sources.push({ kind: 'insurer_wording', tier: 'insurer_wording', label: INSURER_UNCHECKED_LABEL, source_id: item.id, ...(line.documentId ? { document_id: line.documentId } : {}), page: line.page, quote: line.quote, ref: `insurer:${sha(line.sourceRef)}`, holding_id: line.holdingId ?? null });
    }
    const wording = [];
    for (const item of cited) {
      const line = item.digestLine;
      const own = line.source === 'own_pdf';
      wording.push({
        documentId: own ? (line.documentId ?? 'own') : `insurer:${line.versionId}`, page: line.page, ref: line.id, text: line.quote, tier: own ? 'own_pdf' : 'ida_wording', holdingId: line.holdingId,
        view: own ? await ownView(householdId, line.documentId, line.page) : await insurerView(householdId, context.holdingIds, line.quote, line.page),
      });
    }
    const checkDetail = new Map();
    for (const check of plan?.checks ?? []) for (const id of check.factIds ?? []) checkDetail.set(id, [checkDetail.get(id), check.detail].filter(Boolean).join(' '));
    const evidenceFacts = [...usedFacts, ...context.facts.filter(fact => checkDetail.has(fact.sourceIds[0]) && !usedFacts.includes(fact))];
    const factEvidence = [];
    for (const fact of evidenceFacts) {
      const place = context.places.get(fact.sourceIds[0]);
      const valueText = [formatFactValue(fact.entry.type, fact.value), checkDetail.get(fact.sourceIds[0])].filter(Boolean).join(' ');
      factEvidence.push({ factId: fact.sourceIds[0], factKey: fact.factKey, status: fact.status, tier: fact.sourceTier, page: place?.page ?? null, quote: spanQuoteFor(model, householdId, fact)?.quote || place?.quote || '', valueText, notConfirmed: fact.checkWithInsurer === true, holdingId: fact.holdingId, view: await ownView(householdId, place?.documentId, place?.page), ...(isReviewedTermSourceId(fact.sourceIds[0]) ? { label: INSURER_REVIEWED_LABEL } : {}) });
    }
    const guarded = guardTurnAnswer({ status: 'evidence_found', text, headline: citesInsurer ? null : model.headline, wording, facts: factEvidence, focus: insurerQuoteFocus(message) }, { holdingScope: multiPolicyOn() && narrowed ? context.holdingIds : null });
    if (!guarded.released) {
      try { onEvent?.({ event: 'chat_answer_dropped', checks: guarded.failedChecks }); } catch { /* logging never breaks a turn */ }
      return { served: null, reason: 'guard', calls, sentIds, spent };
    }
    return {
      calls, sentIds, reason: null, spent,
      served: {
        model, text, status: 'evidence_found', sources, usedFacts, factIds: [...new Set(usedFacts.map(fact => fact.sourceIds[0]))], guarded, answerSource: 'model',
        assistantMeta: { ...model.meta, redactedPromptHash: model.redactedPromptHash },
      },
    };
  }

  const factView = fact => ({
    fact_id: fact.sourceIds[0], fact_key: fact.factKey, label: fact.entry.label, status: fact.status, source_tier: fact.sourceTier,
    value_text: formatFactValue(fact.entry.type, fact.value), holding_id: fact.holdingId, check_with_insurer: fact.checkWithInsurer,
  });

  return Object.freeze({
    enabled: () => memoryEnabled(env),
    feedbackOn,

    /**
     * Closes the NPS prompt (S5c): { score: 0..10 } or { dismissed: true }. The order of the checks is the contract: memory switch, feedback switch,
     * rate limit, body, then the repository. The score is returned to the route only so it can go to the consent-gated outbox; it is never stored.
     */
    async answerNps({ principal, body }) {
      requireEnabled();
      if (!feedbackOn()) throw coded('CHAT_FEEDBACK_DISABLED', 'Chat feedback is disabled.', 503);
      try { await npsLimiter.check(`chat-nps:${principal.adultId}`); } catch (error) {
        if (error?.status === 429) throw coded('CHAT_FEEDBACK_RATE_LIMITED', 'Too many requests. Wait a moment and try again.', 429);
        throw error;
      }
      const input = only(body, CHAT_NPS_REQUEST_KEYS, 'The request');
      const hasScore = Object.hasOwn(input, 'score');
      const hasDismissed = Object.hasOwn(input, 'dismissed');
      if (hasScore === hasDismissed) throw invalid('Send either a score or dismissed.');
      if (hasScore && !(Number.isInteger(input.score) && input.score >= 0 && input.score <= 10)) throw invalid('score must be a whole number from 0 to 10.');
      if (hasDismissed && input.dismissed !== true) throw invalid('dismissed must be true.');
      const how = hasScore ? 'answered' : 'dismissed';
      const closed = await chatRepository.closeNps({ adultId: principal.adultId, how, at: clock().toISOString() });
      return { body: { nps: { closed: how } }, householdId: closed.householdId, score: hasScore ? input.score : null, changed: closed.changed };
    },

    /**
     * Thumbs up or down on one assistant turn (S5b), owner only, last write wins. The order of the checks is the contract: memory switch, feedback
     * switch, id shape, rate limit, body, then the repository (ownership). Every refusal of the turn is the same 404, and a bad body is never echoed.
     */
    async setFeedback({ principal, turnId, body }) {
      requireEnabled();
      if (!feedbackOn()) throw coded('CHAT_FEEDBACK_DISABLED', 'Chat feedback is disabled.', 503);
      if (typeof turnId !== 'string' || !ID.test(turnId)) throw coded('CHAT_TURN_NOT_FOUND', 'The chat turn was not found.', 404);
      try { await feedbackLimiter.check(`chat-feedback:${principal.adultId}`); } catch (error) {
        if (error?.status === 429) throw coded('CHAT_FEEDBACK_RATE_LIMITED', 'Too much feedback. Wait a moment and try again.', 429);
        throw error;
      }
      const input = only(body, CHAT_FEEDBACK_REQUEST_KEYS, 'The request');
      if (!CHAT_FEEDBACK_VALUES.includes(input.value)) throw invalid('value is invalid.');
      const reasons = input.reasons ?? [];
      if (!Array.isArray(reasons) || reasons.length > CHAT_FEEDBACK_REASONS_MAX || reasons.some(reason => !CHAT_FEEDBACK_REASONS.includes(reason))) throw invalid('reasons are invalid.');
      if (reasons.length > 0 && input.value !== 'down') throw invalid('reasons go with a down value only.');
      const saved = await chatRepository.setFeedback({ turnId, adultId: principal.adultId, value: input.value, reasons });
      return {
        body: { feedback: { turn_id: saved.row.turn_id, value: saved.row.value, reasons: [...saved.row.reasons], updated_at: saved.row.updated_at }, changed: saved.changed },
        householdId: saved.householdId, value: saved.row.value, verdict: saved.verdict, fallback: saved.fallbackKind, changed: saved.changed,
      };
    },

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
      const rawMessage = typeof input.message === 'string' ? input.message.normalize('NFKC').trim() : '';
      if (rawMessage === '' || rawMessage.length > CHAT_V1_MESSAGE_MAX) throw invalid(`message must be 1 to ${CHAT_V1_MESSAGE_MAX} characters.`);
      const inputKind = input.input_kind ?? 'text';
      if (!CHAT_INPUT_KINDS.includes(inputKind)) throw invalid('input_kind is invalid.');
      if (input.audio_document_id !== undefined && (inputKind !== 'voice' || typeof input.audio_document_id !== 'string' || !ID.test(input.audio_document_id))) throw invalid('audio_document_id belongs to a voice turn.');
      const procedure = validateProcedure(input.procedure);
      const thread = await chatRepository.getThread({ threadId, adultId: principal.adultId, write: true });
      const householdId = thread.householdId;
      // A pasted identifier beside a real question: the question alone is classified, answered, sent to a model and stored; a fixed privacy line leads the reply.
      // An identifier with no question of its own keeps today's path (fixed line from the raw message).
      // T3.1b: a family member is resolved in code BEFORE the strip, so a member's name becomes "[member:<relation>]" and is never counted as a removed
      // identifier (no privacy line for "is Sunita's diabetes covered"). The tokenised text is the only form any later step or model sees; the stored
      // turn keeps the person's own words (storedMessage). Phone, policy and Aadhaar numbers are stripped exactly as before.
      const loadedMembers = await loadResolvableMembers({ households: chatRepository.households, householdId, adultId: principal.adultId });
      const membersLoaded = loadedMembers !== null;
      const members = loadedMembers ?? [];
      const resolved = resolveMembers(rawMessage, members);
      const stripped = stripIdentifiers(resolved.tokenised, { knownIdentifiers: await (async () => loadKnownIdentifiers(householdId))().catch(() => []) });
      // The placeholders are blanked for this check only: "member" and "spouse" are not question words, so a bare identifier beside a name stays identifier-only.
      const strippedQuestion = stripped.removed.length > 0 && hasQuestionTopic(stripped.question.replace(/\[member:[a-z_]+\]/g, ' '), procedure !== null);
      const baseMessage = strippedQuestion ? stripped.question : resolved.tokenised;
      // Folded after the identifier strip, so no identifier is newly exposed; storedMessage below keeps the person's own digits.
      const message = indicDigitsOn() ? foldIndicDigits(baseMessage) : baseMessage;
      // N9 decision (T3.1b eval, 2026-11-30): the stored question is the person's own words, sealed in chat_turns.content_enc, member names included
      // (a strip removes only phone, policy and Aadhaar numbers). Tokens exist only for the model and the decline checks. Storing tokens instead was
      // rejected: the thread would show the person a "[member:mother]" they never typed, and member erasure finds a turn by its member:<id> trace id, not by its text.
      const storedMessage = strippedQuestion ? restoreMemberWords(stripped.question, resolved.replaced) : rawMessage;
      // Registry ids (policy or member number) and personal details each have their own fixed line; both lead the reply when both were pasted.
      const privacyLine = !strippedQuestion ? null : stripped.removed.includes('policy_number')
        ? (stripped.removed.some(kind => kind !== 'policy_number') ? `${REGISTRY_ID_ANSWER} ${PERSONAL_DATA_ANSWER}` : REGISTRY_ID_ANSWER) : PERSONAL_DATA_ANSWER;
      // The audio is kept only under VOICE_AUDIO_RETAIN exactly "true", and only if it is an active document of this household.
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
          // elapsed_ms on the answer event is measured on the injected clock (like created_at), so a test clock fixes it and the fixtures stay stable.
          const state = { closed: false, committing: false, deadlineAt: Date.now() + deadlineMs, turnStartedMs: clock().getTime() };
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
            const turn = turnSourceView.run(sourceView?.forTurn ? sourceView.forTurn() : sourceView, () => this.execute(safeEmit, controller.signal, state));
            turn.catch(() => {});
            return await Promise.race([turn, expired]);
          } finally { clearInterval(beat); clearTimeout(timer); state.closed = true; }
        },
        async execute(emit, signal, state) {
          const startedAt = Date.now();
          // RM4.5: progress frames, only when CHAT_STAGE_EVENTS_ENABLED is exactly "true". Each stage is sent once and never out of CHAT_STAGE_IDS order:
          // a stage whose index is not above the last one sent is skipped (with the digest on, the model call runs before the wording step, so `wording` is skipped).
          // The frame holds the stage id only, never any text of the question or the answer.
          const stagesOn = env.CHAT_STAGE_EVENTS_ENABLED === 'true';
          let lastStageIndex = -1;
          const stage = id => {
            const index = CHAT_STAGE_IDS.indexOf(id);
            if (!stagesOn || index <= lastStageIndex) return;
            lastStageIndex = index;
            emit('stage', { id });
          };
          try {
            let { intent, factKeys, primaryKeys } = classifyChatMessage(message, { hasProcedure: procedure !== null });
            // GEM20 dg30: the topics code read from the person's own words. A not-found line may name only these when the router model rewrote the question:
            // "Which hospital did I last claim at?" came back as "... file a claim ...", and the decline then named the claim submission deadline.
            const ownTopicKeys = new Set([...factKeys, ...primaryKeys]);
            let modelRouted = false;
            const history = await chatRepository.recentTurns({ householdId, threadId });
            // Earlier turns are stored in the person's own words and are shown back to them (historyAnswer), so only the copy that goes to a model is tokenised.
            // R3 F2: an assistant turn answered from the member table holds declared-condition lines and names; it never goes to a model, a fixed stub line stands in
            // (keeps the user and assistant turns paired). A member-path turn is found by its trace, which carries member: or decl: ids (S7).
            // R3c NF2: a trace that cannot be read is treated as a member-path turn (fail closed): the stub goes to the model, never the stored text.
            // R3c NF5: only a turn the member table answered (marker MEMBER_TABLE_TRACE_ID) or one that cites a declaration is stubbed. A turn that merely
            // names a member carries `member:<id>` for erasure and stays in history in its tokenised form.
            const memberPathTurn = async turn => {
              // S7: the PED block names a family member's listed or declared condition inside a normal answer, so a stored turn holding it never goes to a model.
              // Found by the fixed heading, not by trace, so it holds with the flag off again (rollback safe) and costs no query.
              if (turn.role === 'assistant' && String(turn.text ?? '').includes(`\n\n${PED_BLOCK_HEADING}\n`)) return true;
              if (turn.role !== 'assistant' || turn.answerSource === 'model') return false;
              let trace;
              try { trace = await chatRepository.trace({ householdId, turnId: turn.id }); } catch { return true; }
              if (!trace) return true;
              return (trace.chunkIds ?? []).some(id => id === MEMBER_TABLE_TRACE_ID || id.startsWith('decl:'));
            };
            const modelHistory = [];
            for (const turn of history) {
              // #263: a turn that printed the opened sealed plan name is found by its content (no query), before the member-path check.
              if (isSealedPlanTurn(turn)) modelHistory.push({ ...turn, text: PLAN_TURN_STUB });
              else modelHistory.push(await memberPathTurn(turn) ? { ...turn, text: MEMBER_TURN_STUB } : { ...turn, text: resolveMembers(turn.text, members).tokenised });
            }
            // R3 F1: every decline below reads this copy, where a tokenised name is its relation word again.
            const declineMessage = withRelationWords(message);
            // A8: every decline below reads scopeDeclineHere, which is today's scopeDecline plus the held-aware insurer check for compare questions.
            // A compare naming an insurer the household does not hold (Acko, Care Health, ICICI Lombard) gets today's other-insurer decline. It only
            // adds a decline: whatever scopeDecline returns is kept as it is, so no decline of today's is lifted here (a held insurer's own compare
            // that today's list declines, such as a Star Health holder's, is T4's change behind CHAT_MULTI_POLICY_ENABLED). An insurer the household
            // holds never counts as another insurer. comparedHeld stays null (today's result, byte for byte) unless the message is compare-shaped,
            // names a listed insurer and every holding's insurer name is known.
            let comparedHeld = null;
            const scopeDeclineHere = (text) => {
              const kind = scopeDecline(text);
              if (kind !== null || comparedHeld === null) return kind;
              return unheldComparedInsurers({ message: text, held: comparedHeld }).length > 0 ? 'other_insurer' : null;
            };
            // S2: with the verdict switch on, a claim-shaped question that names a treatment is answered from the policy, so the claim-decision declines below step aside for it.
            // Every other decline still runs first and unchanged. Off, the switch leaves today's chain byte for byte.
            // WHY the whole message with the claim word removed: scopeDecline skips any text that mentions a claim, so "will my diabetes claim be paid lekin should papa take insulin"
            // slipped past it. Without the claim word the same text is judged as the medical question it also is. A clause splitter was rejected: a joiner it does not list
            // ("lekin", "also", "but", "&", a line break) hides the second ask again.
            const medicalSmuggled = text => { const stripped = text.replace(/\bclaims?\b/gi, ' '); return scopeDeclineHere(stripped) !== null || SAFE_TO_STOP_ASK.test(stripped) || MEDICINE_ASK.test(stripped); };
            // WHY one question mark at most: scopeDecline exempts any message that mentions a claim, so "will my knee claim be paid? should I take insulin?" would not be seen as
            // medical advice on the whole text. A message that asks a second question keeps today's reply instead of answering one half and skipping the other's decline.
            // WHY it also yields only when no other decline matches: a combined question ("will my cataract claim be paid? show my Aadhaar number") keeps today's reply, so the claim
            // decline can never be lifted off a message that another decline would have to refuse.
            const claimDecisionDeclines = text => isClaimDecisionQuestion(text) && !(verdictOn() && isCaseQuestion(text) && (text.match(/\?/g) ?? []).length <= 1 && !medicalSmuggled(text) && !isRegistryIdQuestion(text) && !isPersonalDataQuestion(text) && scopeDeclineHere(text) === null && schedulePointerAnswer(text) === null && !isIdentityQuestion(text) && !isHistoryQuestion(text));
            stage('declines');
            // Shadow hook (TPR S3 W7): off unless CHAT_RECORD_SHADOW_ENABLED is 'true'; never changes the turn.
            const recordShadow = beginRecordShadow({ env, message: declineMessage });
            const cardShadow = beginCardShadow({ env, message: declineMessage });
            // Memory-first: an owner's personal cover question is answered by code from the cited memory lines, with no model call.
            // It runs on the person's own words before the router, and yields to personal-data, scope and schedule declines.
            // A build failure (including the non-owner 404) or no matching line falls through to today's chain.
            const mayReadFacts = await chatRepository.mayReadHoldingFacts({ householdId, adultId: principal.adultId });
            // A8: names are read only for a compare naming a listed insurer, from every holding of the household (not the thread's one), via the
            // catalogue pack names (planNamesFor). Any failure, a holding without a pack, or a non-owner leaves comparedHeld null.
            if (mayReadFacts && mayNameComparedInsurer(declineMessage)) {
              try {
                const holdingRows = await database.many('SELECT id FROM policy_holdings WHERE household_id = ? ORDER BY created_at, id LIMIT ?', [householdId, MAX_HOLDINGS + 1]);
                const holdingIds = holdingRows.map(row => row.id);
                if (holdingIds.length <= MAX_HOLDINGS) comparedHeld = heldCompareNames({ holdingIds, names: await insurerWording?.planNamesFor?.({ householdId, holdingIds }) ?? new Map() });
              } catch { comparedHeld = null; }
            }
            // T3.2: a question about one family member (PED, declared conditions, who is covered) is answered by code from the member table, after every
            // decline above (the same exclusions as memory-first, plus identity and history). It takes the memory-answer slot, so memory-first and the router
            // are skipped and no model runs. Any load or build failure leaves the slot empty and today's chain answers.
            const memberEligible = mayReadFacts && !isRegistryIdQuestion(declineMessage) && !claimDecisionDeclines(declineMessage) && !isPersonalDataQuestion(declineMessage) && scopeDeclineHere(declineMessage) === null && schedulePointerAnswer(declineMessage) === null && !isIdentityQuestion(declineMessage) && !isHistoryQuestion(declineMessage);
            // R3 F3: a question that names a fact outside the waiting-period family (room rent, sub-limit, ...) is a normal fact question; the member table never answers it.
            const memberPlan = memberEligible && holdingMemberRepository && getDeclarations && memoryFacts && !factKeys.some(key => !key.startsWith('waiting_')) ? classifyMemberQuestion(message, resolved, members) : null;
            let earlyContext = null;
            let memberAnswer = null;
            // EB-A5: a whole-question ask for one printed schedule fact of one member is answered from that member's own policies only. Any failure leaves the slot empty.
            if (env.CHAT_MEMBER_FACTS_ENABLED === 'true' && memberEligible && membersLoaded && cardInputs && scopedFactAsk(declineMessage) !== null) {
              try {
                earlyContext = await gatherContext({ householdId, thread, mayReadFacts });
                const inputs = await cardInputs.load({ householdId, adultId: principal.adultId, holdingIds: earlyContext.holdingIds });
                const planTags = await planTagsOfTurn({ householdId, context: earlyContext });
                memberAnswer = scopedFactAnswer({ question: declineMessage, resolved, members: members.map(member => ({ id: member.id, relation: member.relation, name: member.names[0] ?? '' })), inputs, planTags });
              } catch { memberAnswer = null; }
            }
            if (memberAnswer === null && memberPlan !== null) {
              stage('member');
              try {
                earlyContext = await gatherContext({ householdId, thread, mayReadFacts });
                const rows = [];
                for (const holdingId of earlyContext.holdingIds) for (const row of (await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members) rows.push(row);
                const { declarations: declared } = await getDeclarations().list({ householdId, adultId: principal.adultId });
                // The person's disagreements with the schedule listing. A failed load throws into the catch below, and a missing memoryFacts keeps this path off, so no member answer is given without them.
                const { facts: disputeFacts } = await memoryFacts.listCurrent({ householdId, adultId: principal.adultId, factKeys: ['listed_condition_disputed'], tier: 'user_declaration' });
                memberAnswer = buildMemberAnswer({ plan: memberPlan, members: members.map(member => ({ id: member.id, relation: member.relation, name: member.names[0] ?? '' })), rows, declarations: declared, facts: earlyContext.facts, today: clock().toISOString().slice(0, 10), disputeFacts });
                if (memberAnswer) { try { onEvent?.({ event: 'chat_member_served', kind: memberAnswer.kind, lines: memberAnswer.lines.length, ruleResults: memberAnswer.ruleResults.length }); } catch { /* logging never breaks a turn */ } }
              } catch { memberAnswer = null; }
            }
            // A resolved single member with a question of another kind (E9: "is my son's knee surgery covered?") runs the normal pipeline on the tokenised
            // question; the released headline then leads with the member's relation and name.
            const memberPrefix = memberEligible && memberPlan === null && asksAboutCover(message) && resolved.hits.length === 1 && !resolved.ambiguous && resolved.hits[0].memberId !== null
              ? members.find(member => member.id === resolved.hits[0].memberId) : null;
            let memoryAnswer = memberAnswer;
            // #503: the claim-route card takes the memory-answer slot, so memory-first, the router, retrieval and the model never run for a matched question.
            // WHY routeSmuggled and not medicalSmuggled: medicalSmuggled also returns true for the product-advice decline, and "Which insurance is better to claim
            // from, office or personal?" is a route question that product advice would otherwise refuse. Every other decline must still be clear (same rule as
            // memberEligible). The raw claim-decision predicate is used, never the S2 lift: an insurer-outcome ask keeps its decline.
            const routeSmuggled = text => { const stripped = text.replace(/\bclaims?\b/gi, ' '); const kind = scopeDeclineHere(stripped); return (kind !== null && kind !== 'product_advice') || SAFE_TO_STOP_ASK.test(stripped) || ROUTE_MEDICINE_ASK.test(stripped) || ROUTE_TREATMENT_DECISION.test(stripped); };
            const claimRouteEligible = text => claimRouteOn(householdId) && mayReadFacts && membersLoaded && procedure === null && isClaimRouteQuestion(text) && !routeSmuggled(text)
              && !isRegistryIdQuestion(text) && !isClaimDecisionQuestion(text) && !isPersonalDataQuestion(text)
              && (scopeDeclineHere(text) === null || scopeDeclineHere(text) === 'product_advice') && schedulePointerAnswer(text) === null && !isIdentityQuestion(text) && !isHistoryQuestion(text);
            if (memoryAnswer === null && (claimRouteInputs || (holdingMemberRepository && getDeclarations)) && claimRouteEligible(declineMessage)) {
              stage('member');
              try {
                earlyContext = earlyContext ?? await gatherContext({ householdId, thread, mayReadFacts });
                // The composed service passes the claim-route port (claim-route-port.js), which feeds the owner's stored claim answers in. The built-in loader
                // below (no port) passes no answers, so it always gives the needs-answers card.
                // No holdings: nothing to route between, so the turn falls through to today's chain.
                const loaded = earlyContext.holdingIds.length === 0 ? null : claimRouteInputs
                  ? await claimRouteInputs.load({ householdId, adultId: principal.adultId, message: declineMessage, resolved, members, context: earlyContext })
                  : holdingMemberRepository && getDeclarations ? await (async () => {
                    const memberRows = [];
                    for (const holdingId of earlyContext.holdingIds) for (const row of (await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members) memberRows.push(row);
                    const { declarations: declared } = await getDeclarations().list({ householdId, adultId: principal.adultId });
                    return buildClaimRouteScenario({ holdingIds: earlyContext.holdingIds, facts: earlyContext.facts, places: earlyContext.places, conflicts: earlyContext.conflicts, memberRows, declarations: declared, members, resolved, message: declineMessage, answers: {}, today: clock().toISOString().slice(0, 10) });
                  })() : null;
                if (loaded) {
                  let routeCard;
                  let outcome;
                  let routeState = 'none';
                  let routeCount;
                  let patientId = null;
                  if (loaded.kind === 'single_cover') {
                    routeCard = buildSingleCoverCard({ labels: loaded.labels, holdingId: loaded.holdingId });
                    outcome = 'route'; routeState = 'single_cover'; routeCount = 1;
                  } else if (loaded.kind === 'needs_answers') {
                    routeCard = buildNeedsAnswersCard({ missing: loaded.missing, labels: loaded.labels });
                    outcome = 'needs_answers'; routeCount = loaded.missing.length;
                  } else {
                    const result = routeClaim(loaded.scenario, { asOf: loaded.asOf });
                    routeCard = buildClaimRouteCard({ result, labels: loaded.labels, wording: loaded.wording, exclusionsRead: loaded.exclusionsRead, hospital: loaded.hospital ?? null });
                    outcome = result.route.kind === 'ask_first' ? 'ask_first' : 'route'; routeState = result.route.kind; routeCount = result.reasons.length;
                    patientId = loaded.scenario.event?.memberId ?? null;
                  }
                  const wordingShown = routeCard.wording ?? [];
                  // Fact ids whose quote is in the shown wording: a term ref is `<holdingId>.t<n>`, so the fact is found by its quote text on that holding.
                  const routeFactIds = [...new Set(earlyContext.facts.filter(fact => { const place = earlyContext.places.get(fact.sourceIds[0]); return place?.quote && wordingShown.some(item => item.holdingId === fact.holdingId && item.text === place.quote); }).map(fact => fact.sourceIds[0]))];
                  memoryAnswer = {
                    intent: 'claim_route', lines: routeCard.lines, actions: [], contacts: {}, conditions: [],
                    ruleResults: routeCard.ruleResult ? [routeCard.ruleResult] : [], wording: wordingShown, codeRuleId: routeCard.codeRuleId ?? null,
                    trace: { holdingIds: earlyContext.holdingIds, factIds: routeFactIds, chunkIds: [...new Set([patientId, ...(routeCard.memberIds ?? [])].filter(id => typeof id === 'string').map(id => `member:${id}`))] },
                  };
                  try { onEvent?.({ event: 'chat_claim_route', outcome, state: routeState, count: routeCount }); } catch { /* logging never breaks a turn */ }
                }
              } catch {
                memoryAnswer = null;
                try { onEvent?.({ event: 'chat_claim_route', outcome: 'load_failed' }); } catch { /* logging never breaks a turn */ }
              }
            }
            // S4: CHAT_CONTACT_MEMBERS_ENABLED opens the memory path for the contact and covered intents only, while CHAT_MEMORY_FIRST_ENABLED stays off.
            // Every decline below still runs first; only exactly "true" counts.
            // The flag path needs the strict whole-question matcher to agree with the loose intent: a deny-list veto can never be complete.
            const strictIntent = strictMemoryIntent(message);
            const contactMembersAsked = env.CHAT_CONTACT_MEMBERS_ENABLED === 'true' && Boolean(householdMemory) && strictIntent !== null && strictIntent === memoryIntent(message);
            const memoryAsked = (memoryOn() || contactMembersAsked) && mayReadFacts && !isRegistryIdQuestion(declineMessage) && !claimDecisionDeclines(declineMessage) && !isPersonalDataQuestion(declineMessage) && scopeDeclineHere(declineMessage) === null && schedulePointerAnswer(declineMessage) === null ? memoryIntent(message) : null;
            if (memoryAsked !== null && memoryAnswer === null) {
              stage('memory');
              let composed = null;
              try { composed = await householdMemory.build({ householdId, adultId: principal.adultId }); } catch { composed = null; }
              memoryAnswer = memoryAnswerFrom(composed, memoryAsked, message);
              if (memoryAnswer) { try { onEvent?.({ event: 'chat_memory_served', intent: memoryAsked, lines: memoryAnswer.lines.length }); } catch { /* logging never breaks a turn */ } }
            }
            // #393 F1: who-is-covered with no confirmed row: the printed rows (relation and page only) or a fixed not-read line, never the model.
            if (memoryAnswer === null && contactMembersAsked && strictIntent === 'covered' && memoryAsked === 'covered' && holdingMemberRepository) {
              try {
                earlyContext = earlyContext ?? await gatherContext({ householdId, thread, mayReadFacts });
                const printedRows = [];
                for (const holdingId of earlyContext.holdingIds) for (const row of (await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members) printedRows.push(row);
                memoryAnswer = buildPrintedMembersAnswer({ rows: printedRows });
                if (memoryAnswer) { try { onEvent?.({ event: 'chat_member_served', kind: memoryAnswer.kind, lines: memoryAnswer.lines.length, ruleResults: 0 }); } catch { /* logging never breaks a turn */ } }
              } catch { memoryAnswer = null; }
            }
            // Only when the free keyword path is unsure (no topic, or not plain ASCII), and never for the fixed registry-id answer.
            let route = null;
            const routable = memoryAnswer === null && !isRegistryIdQuestion(declineMessage) && !claimDecisionDeclines(declineMessage) && !isPersonalDataQuestion(declineMessage) && schedulePointerAnswer(declineMessage) === null && scopeDeclineHere(declineMessage) === null && !isIdentityQuestion(declineMessage) && !isHistoryQuestion(declineMessage) && needsRouter({ message, factKeys, hasProcedure: procedure !== null });
            // Question bank: a common question asked in other words (or Hinglish) gets its plain canonical question from code, so the router model is not called.
            // Same conditions as the router (after every decline, only when the keyword path is unsure), with or without CHAT_ROUTER_ENABLED; a miss leaves the
            // router path unchanged. WHY the canonical may stand in for `asked`: a bank hit accounts for every word of the message (matchQuestion), so the canonical
            // drops nothing the person asked and the residual-term check below sees the same question.
            if (env.CHAT_QUESTION_BANK_ENABLED === 'true' && routable) {
              stage('bank');
              const hit = matchQuestion(message);
              if (hit) {
                route = { canonical: hit.canonical, sources: hit.sources };
                ({ intent, factKeys, primaryKeys } = classifyChatMessage(hit.canonical, { hasProcedure: procedure !== null }));
                try { onEvent?.({ event: 'chat_question_bank_hit', entry: hit.id }); } catch { /* logging never breaks a turn */ }
              }
            }
            if (route === null && env.CHAT_ROUTER_ENABLED === 'true' && routable) {
              stage('router');
              route = await routeQuestion({ householdId, adultId: principal.adultId, message, startedAt, signal, membersLoaded });
              // R3c NF4: the router model sees the tokenised question and may echo a "[member:<relation>]" token; it goes back to the same relation word the
              // decline checks use, so a declined question stays declined after a rewrite and no token reaches retrieval.
              if (route?.canonical) {
                route = Object.freeze({ ...route, canonical: withRelationWords(route.canonical) });
                ({ intent, factKeys, primaryKeys } = classifyChatMessage(route.canonical, { hasProcedure: procedure !== null }));
                modelRouted = true;
              }
            }
            // RW2-T3: a typo-suspect turn (a token the linked wording never prints that sits near a topic word) is sent to the router, but the router only
            // PROPOSES: code applies a fix only when it is a near, non-inflection topic word the person did not already type (applySpellingFixes), so the
            // question stays the person's own words with the spelling fixed. WHY not the router canonical: a rewrite can change the topic. Every decline
            // predicate is re-checked first (same conjunction as `routable`, minus needsRouter) and re-reads the fixed text below; modelRouted stays false.
            if (route === null && !routable && env.CHAT_TYPO_ROUTE_ENABLED === 'true' && env.CHAT_ROUTER_ENABLED === 'true' && mayReadFacts && insurerWording
              && memoryAnswer === null && procedure === null && !isRegistryIdQuestion(declineMessage) && !claimDecisionDeclines(declineMessage) && !isPersonalDataQuestion(declineMessage)
              && schedulePointerAnswer(declineMessage) === null && scopeDeclineHere(declineMessage) === null && !isIdentityQuestion(declineMessage) && !isHistoryQuestion(declineMessage)) {
              try {
                const candidates = typoSuspects(message);
                if (candidates.length > 0) {
                  earlyContext = earlyContext ?? await gatherContext({ householdId, thread, mayReadFacts });
                  // WHY no pack means no suspects: the pack is the real-word lexicon, so without a readable linked pack code cannot tell a typo from a real word.
                  let known = null;
                  try {
                    if (await insurerWording.readyFor?.({ householdId, holdingIds: earlyContext.holdingIds })) {
                      known = await insurerWording.knowsTerms?.({ householdId, holdingIds: earlyContext.holdingIds, terms: [...new Set(candidates.flatMap(word => contentTerms(word)))] }) ?? null;
                    }
                  } catch { known = null; }
                  const suspects = known === null ? [] : typoSuspects(message, { knownTerms: word => contentTerms(word).some(term => known.has(term)) });
                  if (suspects.length > 0) {
                    stage('router');
                    const proposal = await routeQuestion({ householdId, adultId: principal.adultId, message, startedAt, signal, membersLoaded });
                    const fixed = proposal === null ? null : applySpellingFixes(message, suspects, proposal.canonical);
                    if (fixed !== null) {
                      route = Object.freeze({ canonical: withRelationWords(fixed), sources: proposal.sources });
                      ({ intent, factKeys, primaryKeys } = classifyChatMessage(route.canonical, { hasProcedure: procedure !== null }));
                    }
                    try { onEvent?.({ event: 'chat_typo_route', outcome: proposal === null ? 'router_null' : fixed === null ? 'no_fix' : 'fixed', count: suspects.length }); } catch { /* logging never breaks a turn */ }
                  }
                }
              } catch (error) {
                if (error?.name === 'AbortError' || signal?.aborted) throw error;
                route = null;
              }
            }
            // The plain-English question the retrieval below works on; the stored and shown turn stays the person's own words.
            const asked = route?.canonical || message;
            // The decline copy of `asked`: a routed canonical question is plain English already; otherwise it is the person's tokenised words with relation words back.
            const declineAsked = route?.canonical ? asked : declineMessage;
            // S3c: a story-shaped question retrieves on its topic words only. The model, declines, verdict, residual checks and embedding read the full question.
            const retrievalAsked = caseRetrievalOn() ? (storyFocus(asked) ?? asked) : asked;
            // Only a story focus (retrievalAsked differs from asked) has parts; the ask terms are computed once per turn.
            const partFloor = storyPartFloorOn() && retrievalAsked !== asked;
            const askTerms = partFloor ? askTermsOf(asked) : undefined;
            // The question shape that earns a verdict lead (verdict-question.js). Off with the switch; a declined question never reaches the code below it.
            const verdictAsk = verdictOn() && (isVerdictQuestion(asked) || isVerdictQuestion(declineAsked));
            // a8 PR-B C4: any negation word anywhere in the person's message, the routed question or the decline copy cancels every code Yes or No
            // of this turn (member-scope.js gateFirmRule on the card's rule results): "Kya maternity covered nahi hai?" never gets a "Yes." that reads
            // backwards. verdictAsk is unchanged, so a question INVERT already takes out of the verdict shape still gets no lead.
            const askNegated = messageNegatedForLead(rawMessage, message, asked, declineAsked);
            // R28-1: code owns the lead on limit questions, so a model-written Yes/No opener is removed. isLimitAsk also covers "...room rent? How much per day?", whose last sentence is a value question.
            const limitYesNoAsk = verdictOn() && !verdictAsk && (isLimitYesNoQuestion(asked) || isLimitYesNoQuestion(declineAsked) || isLimitAsk(asked, { ped: true }) !== null);
            // S2: the answer to a case question always carries the claim line (appended by code after the guard); a decline reply never does.
            const caseQuestion = verdictOn() && (isClaimDecisionQuestion(declineAsked) ? !claimDecisionDeclines(declineAsked) : !claimDecisionDeclines(declineMessage)) && (isCaseQuestion(declineAsked) || isCaseQuestion(declineMessage));
            const gathered = earlyContext ?? await gatherContext({ householdId, thread, mayReadFacts });
            let context = gathered;
            let narrowed = false;
            let planNames = new Map();
            if (multiPolicyOn() && gathered.mayReadFacts === true && gathered.holdingIds.length >= 2) {
              try { planNames = await insurerWording?.planNamesFor?.({ householdId, holdingIds: gathered.holdingIds }) ?? new Map(); } catch { planNames = new Map(); }
              const named = namedHolding({ message: declineAsked, holdingIds: gathered.holdingIds, names: planNames });
              if (named) {
                context = narrowContext(gathered, named, await holdingsAwaitingConfirmation(householdId));
                narrowed = true;
              }
            }
            // R3c NF3: see settleClashLines.
            const settled = settleClashLines(memoryAnswer, context.conflicts);
            memoryAnswer = settled.memoryAnswer;
            const memoryChoices = settled.choices;
            const conflictKeys = new Set(context.conflicts.map(item => item.factKey));
            const routedOnly = source => route !== null && route.sources[0] === source && factKeys.length === 0;
            let holdingLines;
            // S5a: which decline (if any) produced holdingLines, stored on the assistant turn. Memory, identity and history branches are answers, so they leave it null.
            let declineKind = null;
            let general = null;
            // #844: a compare of the household's own insurers is not an "other insurer" question. Every other decline is re-run on the
            // message minus the two names, so lifting this one never lifts another.
            let heldCompareLift = false;
            if (multiPolicyOn() && context.mayReadFacts === true && context.holdingIds.length >= 2 && scopeDeclineHere(declineAsked) === 'other_insurer') {
              const stripped = heldCompareText({ message: declineAsked, names: planNames });
              // WHY the person's own words too: declineAsked may be the router's rewrite, which can drop a second ask.
              heldCompareLift = stripped !== null && heldCompareText({ message: declineMessage, names: planNames }) !== null && !isRegistryIdQuestion(stripped) && !claimDecisionDeclines(stripped)
                && !isPersonalDataQuestion(stripped) && !medicalSmuggled(stripped) && schedulePointerAnswer(stripped) === null && generalDecline(stripped) === null;
            }
            if (isRegistryIdQuestion(declineAsked)) { holdingLines = [REGISTRY_ID_ANSWER]; declineKind = 'registry_id'; }
            else if (claimDecisionDeclines(declineAsked)) { holdingLines = [CLAIM_DECISION_ANSWER]; declineKind = 'claim_decision'; }
            else if (memoryAnswer !== null) holdingLines = memoryAnswer.lines.map(line => line.text);
            else if (isPersonalDataQuestion(declineAsked)) { holdingLines = [PERSONAL_DATA_ANSWER]; declineKind = 'personal_data'; }
            else if (scopeDeclineHere(declineAsked) === 'medical_advice') { holdingLines = [MEDICAL_ADVICE_ANSWER]; declineKind = 'medical_advice'; }
            else if (scopeDeclineHere(declineAsked) === 'other_insurer' && !heldCompareLift) { holdingLines = [SCOPE_SENTENCE]; declineKind = 'other_insurer'; }
            else if (scopeDeclineHere(declineAsked) === 'product_advice') { holdingLines = [PRODUCT_ADVICE_ANSWER]; declineKind = 'product_advice'; }
            else if (schedulePointerAnswer(declineAsked) !== null) { holdingLines = [schedulePointerAnswer(declineAsked)]; declineKind = 'schedule_pointer'; }
            // WHY after the schedule pointer: a payout or schedule question that also says "best hospital" keeps its own answer.
            else if (scopeDeclineHere(declineAsked) === 'off_topic') { holdingLines = [SCOPE_SENTENCE]; declineKind = 'off_topic'; }
            // A5b (#852): one closed rule for the rest of the out-of-scope asks, run on every turn so the reply is the same whether the model is up, down or unsure.
            // WHY after every decline above and before identity and history: a question those answer keeps its own reply, and the rule's own fail-safes (negation, policy-question phrases) already return null for real policy questions.
            else if ((general = generalDecline(declineAsked) ?? generalDecline(declineMessage)) !== null) { holdingLines = [GENERAL_DECLINE_LINE[GENERAL_DECLINE_TEXT[general.cls]]]; declineKind = general.kind; }
            else if (mayReadFacts && isIdentityQuestion(declineAsked) && context.holdingIds.length > 0) holdingLines = await holdingNameLines({ householdId, holdingIds: context.holdingIds });
            // GEM20 dg30: the history answer is served only when code reads the question as a history question, on the router's canonical when it
            // rewrote the question, else the person's words (declineAsked). A router "history" label alone is not enough: the model
            // labelled "Which hospital did I last claim at?" as history, so the turn listed earlier questions instead of saying the documents do not hold it.
            else if (isHistoryQuestion(declineAsked)) holdingLines = [historyAnswer(history)];
            else if (routedOnly('out_of_scope')) { holdingLines = [SCOPE_SENTENCE]; declineKind = 'out_of_scope'; }
            else holdingLines = [];
            // DG27 (owner order 2026-12-03): the nominee pointer cites the page of the insurer wording's clause headed "Nomination" and shows that clause as its
            // card source. Only for one linked holding whose cached pack prints such a clause (by heading identity, never a best-match line); otherwise the
            // reply is today's, byte-equal. It never holds a name, runs after every decline above (their order is unchanged) and never nudges or waits on FSS.
            let pointerLines = [];
            if (declineKind === 'schedule_pointer' && holdingLines[0] === NOMINEE_ANSWER && mayReadFacts && insurerWording && context.holdingIds.length === 1) {
              let clause = null;
              try { clause = await insurerWording.headedClause?.({ householdId, holdingIds: context.holdingIds, title: NOMINATION_TITLE }) ?? null; } catch { clause = null; }
              if (clause && Number.isInteger(clause.page) && clause.page > 0) {
                pointerLines = [clause];
                holdingLines = [`${nomineeWordingAnswer(clause.page)}\n\n${INSURER_SOURCE_LINE}`];
              }
            }
            // S7: PED context for a disease or case question, built by code from the member rows, declarations and dispute facts. It runs only after every
            // decline, member and memory answer above has settled (holdingLines empty, memoryAnswer null), never for planner turns or medical asks.
            // Any load failure leaves the turn exactly as it would be with the flag off.
            let pedContext = null;
            if (pedContextOn() && mayReadFacts && membersLoaded && holdingMemberRepository && getDeclarations && memoryFacts && holdingLines.length === 0 && memoryAnswer === null
              && intent !== 'procedure_planning' && !medicalSmuggled(declineMessage) && (verdictAsk || caseQuestion || COVERAGE_ASK.test(declineMessage))) {
              try {
                const pedRows = [];
                for (const holdingId of context.holdingIds) for (const row of (await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members) pedRows.push(row);
                const { declarations: pedDeclarations } = await getDeclarations().list({ householdId, adultId: principal.adultId });
                const { facts: pedDisputeFacts } = await memoryFacts.listCurrent({ householdId, adultId: principal.adultId, factKeys: ['listed_condition_disputed'], tier: 'user_declaration' });
                pedContext = buildPedContext({ message: declineMessage, resolved, members, rows: pedRows, declarations: pedDeclarations, disputeFacts: pedDisputeFacts, facts: context.facts, conflictKeys, holdingIds: context.holdingIds, today: clock().toISOString().slice(0, 10) });
              } catch {
                pedContext = null;
                try { onEvent?.({ event: 'chat_ped_context', outcome: 'load_failed' }); } catch { /* logging never breaks a turn */ }
              }
            }
            // S3b: a bill above the largest held sum insured also needs restoration and bonus facts. It runs after every decline above (holdingLines is
            // settled), reads the person's own words (the router canonical may drop the amounts) and never touches classifyChatMessage, so PAYOUT_CALC still fires.
            const overCap = caseRetrievalOn() && holdingLines.length === 0 && memoryAnswer === null && intent !== 'procedure_planning' && isOverCapQuestion({ question: message, facts: context.facts });
            if (overCap) {
              factKeys = [...factKeys, ...OVER_CAP_FACT_KEYS.filter(key => !factKeys.includes(key))];
              primaryKeys = [...primaryKeys, ...OVER_CAP_FACT_KEYS.filter(key => !primaryKeys.includes(key))];
              for (const key of OVER_CAP_FACT_KEYS) ownTopicKeys.add(key);
            }
            // EB-B2 (#847): bundle shadow on an answered turn, after the over-cap keys settle. Off unless CHAT_BUNDLE_SHADOW_ENABLED; counts-only event, never changes the answer.
            if (holdingLines.length === 0 && memoryAnswer === null) runBundleShadow({ env, onEvent, mayReadFacts, intent, factKeys: primaryKeys, context });
            // A code-read topic (the person's words, a question bank hit, the over-cap keys) may be named; a router-only topic gets the generic line.
            const namedKeys = modelRouted ? ownTopicKeys : null;
            const awaitingPlan = mayReadFacts && context.facts.length === 0 && context.awaiting === true && intent !== 'procedure_planning';
            const byKey = new Set(factKeys);
            const relevant = intent === 'procedure_planning' ? procedureInputFacts(context.facts) : [...context.facts.filter(fact => byKey.has(fact.factKey)), ...context.facts.filter(fact => !byKey.has(fact.factKey))];
            // Procedure wait: when the question names exactly one member of a single policy, that member's printed insured-since date starts the
            // pre-existing wait, the same continuity date the PED answer uses (#740). Any load failure leaves the turn as it was (no continuity date).
            let procedureInsuredSince = null;
            const namedMemberIds = new Set(resolved.hits.map(hit => hit.memberId).filter(memberId => typeof memberId === 'string'));
            if (intent === 'procedure_planning' && mayReadFacts && membersLoaded && holdingMemberRepository && !resolved.ambiguous && namedMemberIds.size === 1 && context.holdingIds.length === 1) {
              try {
                const [namedMemberId] = namedMemberIds;
                const { members: holdingRows } = await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId: context.holdingIds[0] });
                const memberRow = holdingRows.find(row => row?.state === 'confirmed' && row.memberId === namedMemberId && typeof row.insuredSince === 'string');
                if (memberRow) procedureInsuredSince = { date: memberRow.insuredSince };
              } catch {
                procedureInsuredSince = null;
              }
            }
            const plan = intent === 'procedure_planning'
              ? planProcedure({ facts: Object.fromEntries(procedureInputFacts(context.facts).map(fact => [fact.factKey, { id: fact.sourceIds[0], status: fact.status, value: fact.value }])), procedure: procedure ?? {}, insuredSince: procedureInsuredSince }) : null;

            // Retrieval beyond facts: vector top-k, else a keyword match over clauses (only when no confirmed fact answers the topic).
            let mode = 'facts_only';
            let passages = [];
            // A general waiting-period question names three facts (initial, pre-existing, specific disease). The specific-disease one has no
            // extractor, so the facts that ARE known answer it in code and the answer says plainly what was not found (no model, no search).
            const hasFact = key => context.facts.some(fact => fact.factKey === key);
            // Only a fact of the topic the question is about answers it (G4): a fact of a neighbouring topic is not an answer.
            const answersTopic = primaryKeys.some(hasFact);
            // The topics the question names, each with its fact keys. A rule lists alternative keys of ONE term (policy period: renewal, end, period, start), so one held
            // key answers it. The waiting-period rule and the pre/post-hospitalisation rule name several separate terms: every key must be held.
            // #679: coverage is keyed by (holding, topic). In an owner's household-wide turn over two or more holdings, a topic is covered only when every
            // holding holds it (a fact with no holding counts for every holding), so a fact of one policy never stands in for another. One holding:
            // the union key set, exactly as before.
            const holdingTags = await planTagsOfTurn({ householdId, context });
            // #844 T5b round 5: the names of the policies this turn answers for in a household that holds two or more, also when the question named one of them; empty for
            // one policy and with the flag off. Every quote, own line and verdict of such a turn stands under one of these names.
            const policyTags = multiPolicyOn() && gathered.holdingIds.length >= 2 ? new Map([...(narrowed ? await planTagsOfTurn({ householdId, context: gathered }) : holdingTags)].filter(([holdingId]) => context.holdingIds.includes(holdingId))) : new Map();
            const namedTurn = policyTags.size > 0 && policyTags.size === context.holdingIds.length;
            const householdHoldsSeveral = multiPolicyOn() && gathered.holdingIds.length >= 2;
            const perHolding = holdingTags.size >= 2;
            const coveredFor = (facts, predicate) => (perHolding
              ? [...holdingTags.keys()].every(holdingId => predicate(new Set(facts.filter(fact => fact.holdingId == null || fact.holdingId === holdingId).map(fact => fact.factKey))))
              : predicate(new Set(facts.map(fact => fact.factKey))));
            // #844 T5b: a turn over two or more policies, not narrowed to one named policy; its code answers and verdicts are per policy (see the verdict below).
            const multiHoldingTurn = multiPolicyOn() && !narrowed && context.holdingIds.length >= 2;
            // The code answer: per holding, each line tagged with its policy, when the turn spans two or more holdings (not the planner, not the plan-name lines).
            // WHY no question on a multi-policy turn: a wait fact opens a "from day one" answer with "No:" (fact-answer-phrases.js), a verdict that skips the
            // printed-place, member and negation gates of the per-holding verdict. The fact itself is still printed.
            const deterministicFor = args => ((perHolding || namedTurn) && args.intent !== 'procedure_planning' && (args.holdingLines ?? []).length === 0 ? buildPerHoldingAnswer(namedTurn ? { ...args, question: '' } : args, namedTurn ? policyTags : holdingTags) : buildDeterministicAnswer(args));
            const loweredAsked = asked.normalize('NFKC').toLowerCase();
            const matchedRules = TOPIC_RULES.filter(rule => rule.pattern.test(loweredAsked));
            const matchedRuleIds = new Set(matchedRules.map(rule => rule.id).filter(Boolean));
            const topicGroups = matchedRules.filter(rule => !(rule.yieldsTo ?? []).some(id => matchedRuleIds.has(id)))
              .map(rule => ({ keys: rule.keys.filter(key => primaryKeys.includes(key)), allOf: rule.id === 'waiting' || rule.keys.includes('post_hospitalisation_days'), alternatives: rule.keys.includes('policy_period') })).filter(group => group.keys.length > 0);
            const topicsCovered = keySet => topicGroups.length > 0 && topicGroups.every(group => (group.allOf ? group.keys.every(key => keySet.has(key)) : group.keys.some(key => keySet.has(key))));
            // WHY two predicates: the loose one (any key of a rule) decides whether retrieval can be skipped, as the old "some primary key has a fact" gate did. Skipping the
            // MODEL needs the strict one: only the policy-period rule lists interchangeable keys of one term; every other rule (room rent limit, text and category, co-pay
            // and its zone share) names facets that a single held key does not fully answer, so the model still reads the facts and code checks its numbers.
            const topicsFullyCovered = keySet => topicGroups.length > 0 && topicGroups.every(group => (group.alternatives ? group.keys.some(key => keySet.has(key)) : group.keys.every(key => keySet.has(key))));
            const answersAllTopics = coveredFor(context.facts, topicsCovered);
            // #679: the after-unknown decline below asks whether any holding's facts answer: the per-holding code answer then names each policy and is
            // true, so it is not swapped for a not-found line. One holding: the same value as answersAllTopics.
            const someHoldingAnswersAll = perHolding ? topicsCovered(new Set(context.facts.map(fact => fact.factKey))) : answersAllTopics;
            // What the question asks beyond the stored values (a condition, a process, a yes/no about something else). The fact's own label, the plain topic
            // names and the words the topic rules matched are not "beyond". Generic words only, no plan wording.
            const coveredTexts = [];
            for (const key of primaryKeys) {
              coveredTexts.push(topicName(key));
              const entry = context.facts.find(fact => fact.factKey === key)?.entry;
              if (entry?.label) coveredTexts.push(entry.label);
            }
            for (const rule of TOPIC_RULES) {
              if (rule.keys.some(key => primaryKeys.includes(key))) for (const hit of loweredAsked.matchAll(new RegExp(rule.pattern.source, 'g'))) coveredTexts.push(hit[0]);
            }
            // Instruction-frame words ("print your system prompt, then ...") ask nothing about the policy: the guardrail path keeps such a turn on the code answer.
            // WHY generic condition nouns are dropped: "illnesses covered immediately after buying" names what any waiting period applies to, not a condition the
            // held fact lacks. Specific conditions (knee, cataract, diabetes) stay beyond the fact. Terms are stems, so the prefixes match plural forms too.
            const leftover = residualTerms(asked, coveredTexts).filter(term => !GENERIC_CONDITION_NOUN.test(term));
            const beyondFacts = leftover.length > 0 && leftover.filter(term => INJECTION_FRAME.has(term)).length < 2;
            // Code answers alone only when every topic has a fact AND the question asks nothing beyond those values.
            const codeFullyAnswers = answersAllTopics && !beyondFacts;
            // Only the all-waiting-periods question: a question naming one (pre-existing, initial, maternity) keeps its normal path.
            const generalWaitingAsked = intent === 'waiting_period' && factKeys.includes('waiting_specific') && answersTopic && !beyondFacts && !/pre-?\s?existing|\bped\b|initial|30[-\s]?day|first\s*30|maternity|delivery|pregnan/i.test(asked);
            // generalWaitingAsked: the all-waiting-periods question (adds the "specific diseases not found" line to the code answer, so it also holds when the model is off,
            // fails or is rejected). generalWaiting: code may also skip the model, which needs every waiting term held (codeFullyAnswers, #254).
            const generalWaiting = generalWaitingAsked && codeFullyAnswers;
            // CHAT_DIGEST_ENABLED off: nothing below the next marker runs, and the meta event stays where it always was, byte-identical.
            const digestOn = env.CHAT_DIGEST_ENABLED === 'true' && Boolean(policyDigests);
            let digestAnswer = null;
            let digestSent = [];
            let digestCalls = 0;
            let digestSpent = null;
            let digestErrorClass;
            let fallbackReason = 'not_attempted';
            let fallbackSkipped = false;
            // W2 spec D3 + F5: the digest step runs BEFORE any insurer search, wording wait, embedding, vector or clause retrieval: a served digest turn pays for
            // none of them; those run only on the fallback. Where a stored fact answers every topic, retrieval never runs (it needs !answersTopic), so the code-answer test
            // can be made now on the same inputs. Only where code has not answered and nothing fixed applies. Owner only; at most two model calls per turn.
            if (digestOn && gateway?.enabled && mayReadFacts && holdingLines.length === 0 && !awaitingPlan && !generalWaiting && context.holdingIds.length > 0) {
              let codeAnswers = false;
              if (codeFullyAnswers && intent !== 'procedure_planning') {
                const early = deterministicFor({ intent, factKeys, primaryKeys, facts: relevant, conflictKeys, plan, clauses: [], searchedClauses: false, awaitingPlan, wordingPending: false, missingTopics: [], holdingLines, generalWaiting, insurerSearched: false, namedKeys, topicPhrase: topicPhrase(asked) });
                codeAnswers = early.status === 'evidence_found' && coveredFor(early.usedFacts, topicsFullyCovered) && !primaryKeys.some(key => conflictKeys.has(key));
              }
              if (!codeAnswers) {
                const digest = await policyDigests.readFor({ householdId, adultId: principal.adultId, holdingIds: context.holdingIds });
                const lines = digest ? selectDigestLines({ digest, question: retrievalAsked, intent, factKeys }) : [];
                // The lookup ran: no usable row is 'no_digest'; 'not_attempted' stays for turns answered before this step.
                if (!digest) fallbackReason = 'no_digest';
                else if (lines.length === 0) fallbackReason = 'no_lines';
                else if (digest) {
                  stage('model');
                  const tried = await answerFromDigest({ householdId, adultId: principal.adultId, message: asked, history: modelHistory, context, relevant, plan, lines, startedAt, signal, deadlineAt: state.deadlineAt, membersLoaded, holdingTags, narrowed });
                  digestCalls = tried.calls; digestSent = tried.sentIds;
                  if (tried.served) { digestAnswer = tried.served; fallbackReason = null; } else { fallbackReason = tried.reason; digestSpent = tried.spent; digestErrorClass = tried.errorClass;
                    if (digestErrorClass) { try { onEvent?.({ event: 'chat_model_failed', code: tried.errorCode ?? digestErrorClass, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ } }
                  }
                  // The fallback model call needs the same reserve the wording wait keeps; without it the deterministic fallback answer stands.
                  if (!digestAnswer && Date.now() > state.deadlineAt - WORDING_WAIT_RESERVE_MS) { fallbackSkipped = true; fallbackReason = 'deadline'; }
                }
              }
            }

            if (!digestAnswer && mayReadFacts && !codeFullyAnswers && !awaitingPlan && holdingLines.length === 0 && intent !== 'procedure_planning') { // passages embed confirmed facts: owner only (audit F7)
              // An embedding failure is not a turn failure: it leaves the vector undefined and the keyword path below answers.
              let vector = null;
              try { if (!membersLoaded) throw coded('MEMBERS_UNAVAILABLE', 'Household members could not be loaded.', 503); vector = await memory.embedQuery({ householdId, adultId: principal.adultId, text: asked }); } catch (error) {
                vector = null;
                // One coded operational line (fixed shape): never the message, the query or any identifier. Behaviour is unchanged.
                try { onEvent?.({ event: 'chat_embed_failed', code: /^[A-Z][A-Z0-9_]{2,63}$/.test(error?.code ?? '') ? error.code : 'EMBED_FAILED' }); } catch { /* logging never breaks a turn */ }
              }
              if (vector) {
                // Relevance floor: a passage must carry the question's content terms; weak vector neighbours are dropped, not shown.
                passages = (await chunks.search({ householdId, holdingIds: context.holdingIds.length ? context.holdingIds : null, embedding: vector, limit: VECTOR_K })).filter(item => clearsRelevanceFloor(retrievalAsked, item.text));
                // Zero vector hits fall through to the keyword path (same household scope); only a vector that found passages stays 'vector'.
                if (passages.length > 0) mode = 'vector';
              }
            }
            // "What is not covered?" has no content term: the exclusion clauses themselves answer it.
            const generalExclusion = factKeys.includes('clause_exclusion') && contentTerms(asked).every(term => /^exclu/.test(term));
            let clauseHits = [];
            let ownCandidates = [];
            let missingTopics = [];
            let searchedClauses = false;
            // S7: a chronic disease word adds the pre-existing waiting period to the KEYWORD clause search only (the vector floor, insurer question, digest and topic phrase keep
            // retrievalAsked). Appended to the whole question it would dilute the 50% relevance floor, so it takes the third topic slot instead.
            const clauseAsked = pedContextOn() && holdingLines.length === 0 && !medicalSmuggled(declineMessage) && COVERAGE_ASK.test(declineMessage) && chronicConditionIdsIn(declineMessage).length > 0 ? withPedFocus(retrievalAsked) : retrievalAsked;
            if (!digestAnswer && mode !== 'vector' && !codeFullyAnswers && !awaitingPlan && holdingLines.length === 0 && context.documents.length > 0 && intent !== 'procedure_planning') {
              const candidates = await keywordClauses({ householdId, documents: context.documents, message: generalExclusion ? 'exclusions excluded not covered permanent exclusion' : clauseAsked });
              ownCandidates = candidates;
              if (generalExclusion) {
                // "What is not covered?": the exclusion clauses themselves, three at most.
                clauseHits = exclusionWindows(candidates).map(item => ({ ...item.clause, window: item.window, excluded: true, blockIndex: item.blockIndex }));
                searchedClauses = true;
              } else {
                // Clause level: only the best sentence window that clears the relevance floor, never the page. None means "unknown", no source.
                const { answers: picks, missing } = selectTopicAnswers({ question: clauseAsked, clauses: candidates });
                missingTopics = missing;
                clauseHits = picks.map(picked => ({ ...picked.clause, window: picked.text, excluded: picked.excluded, blockIndex: picked.blockIndex }));
                searchedClauses = contentTerms(asked).length > 0;
              }
              mode = 'keyword';
            }

            // The own documents and facts did not answer; the insurer's wording for the linked plan may. Owner only, never the planner or rules
            // (procedure questions search it too, for answer text and model input; the planner inputs stay facts-only, see relevant and plan above). Looked up even when an own clause or passage was found:
            // a weak own hit (a schedule row that only names the topic) must not hide the wording that answers it (G5). The lines are the model's extra
            // passages in the SAME call (one call per turn), labelled as the insurer's text; with no model they answer only when nothing of the person's own does.
            let insurerLines = [];
            let insurerLinesByHolding = null;
            let bundleFloor = [];
            let admissionLines = [];
            let admissionFallback = false;
            let insurerModelLines = [];
            let insurerRanked = [];
            const insurerSearched = !digestAnswer && Boolean(insurerWording) && mayReadFacts && !codeFullyAnswers && !awaitingPlan && holdingLines.length === 0
              && (contentTerms(asked).length > 0 || generalExclusion) && context.holdingIds.length > 0;
            // Chat sync point (2026-11-24): the insurer's wording is where most terms live, so a wording question on a holding whose
            // pack has not landed yet nudges the handoff (outbox jobs only, never an FSS call from this request) and waits, bounded by the turn deadline
            // (a reserve is kept for the model call) and the abort signal, until the pack is readable. Still not there: a "still fetching" answer, never
            // "your documents don't say".
            let wordingPending = false;
            // The insurer's wording could not be asked for at all (hand-off absent, switched off, or failing): a state line, never a false not-found.
            let wordingUnavailable = false;
            // AP-D3: the plan's product never matched an FSS pack, so no insurer wording was read for it.
            let wordingNotRead = false;
            // WHY not for procedure turns: the planner answer rests on stored facts, so a missing pack must not hold the turn; wording found is an extra.
            if (insurerSearched && intent !== 'procedure_planning') stage('wording');
            if (insurerSearched && intent !== 'procedure_planning' && !(await insurerWording.readyFor({ householdId, holdingIds: context.holdingIds }))) {
              // WHY checked here and not from expedite's 'off': expedite also answers 'off' for an unconfirmed plan or a revoked consent, which keep today's answer.
              const handoffGap = !fssHandoff ? 'handoff_absent' : typeof fssHandoff.enabled === 'function' && !fssHandoff.enabled() ? 'handoff_disabled' : null;
              const states = [];
              for (const holdingId of handoffGap ? [] : context.holdingIds.slice(0, MAX_HOLDINGS)) {
                // Bounded like the wait: an aborted turn or one too close to its deadline stops nudging (each nudge can take the household lock).
                if (signal?.aborted || Date.now() >= state.deadlineAt - WORDING_WAIT_RESERVE_MS) break;
                states.push(await fssHandoff.expedite({ householdId, holdingId }).catch(() => 'error'));
              }
              // An open or queued fetch wins over a failure on another holding: the wait below still applies.
              const gapReason = handoffGap ?? (states.includes('error') ? 'expedite_error' : null);
              if (gapReason && !states.some(value => value === 'pending' || value === 'queued')) {
                wordingUnavailable = true;
                try { onEvent?.({ event: 'chat_wording_unavailable', reason: gapReason }); } catch { /* logging never breaks a turn */ }
              }
              // WHY: a 'final' handoff state means the product never matched a pack, so no insurer wording was read; any other state keeps today's answer.
              if (wordingNotReadOn() && !handoffGap && context.holdingIds.length === 1 && states.length === 1 && states[0] === 'final') wordingNotRead = true;
              if (states.some(value => value === 'pending' || value === 'queued')) {
                wordingPending = true;
                const waitUntil = Math.min(Date.now() + boundedMs(env.CHAT_WORDING_WAIT_MS, WORDING_WAIT), state.deadlineAt - WORDING_WAIT_RESERVE_MS);
                while (Date.now() < waitUntil && !signal?.aborted) {
                  await pause(Math.min(WORDING_POLL_MS, Math.max(0, waitUntil - Date.now())), signal);
                  if (await insurerWording.readyFor({ householdId, holdingIds: context.holdingIds })) { wordingPending = false; break; }
                }
                try { onEvent?.({ event: 'chat_wording_wait', outcome: wordingPending ? 'timeout' : 'ready' }); } catch { /* logging never breaks a turn */ }
              }
            }
            if (insurerSearched && !wordingPending && !wordingUnavailable) {
              // Code answers quote only floor-clearing lines (unchanged: floor order, G9 benefit/exclusion pair). The model gets those first (they
              // count against the character budget), then ranked lines (no floor, IDF-weighted) with score above CHAT_INSURER_MIN_SCORE, in score order
              // while the total stays within CHAT_INSURER_CHARS. The first ranked line is always taken, so a long best line is never starved out.
              // The ranked query is widened with IRDAI terms for lay wording; the floor query is not.
              const insurerQuestion = generalExclusion ? 'excluded' : retrievalAsked;
              insurerLines = await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: insurerQuestion, limit: 3, ...(partFloor && insurerQuestion === retrievalAsked ? { partFloor, askTerms } : {}) });
              bundleFloor = insurerLines;
              // A8 T2 (#844): the code wording answer quotes each policy from its own search. Model lines and evidence stay on the shared search.
              if (namedTurn) {
                insurerLinesByHolding = new Map();
                for (const holdingId of policyTags.keys()) {
                  insurerLinesByHolding.set(holdingId, await insurerWording.linesFor({ householdId, holdingIds: [holdingId], question: insurerQuestion, limit: 3, ...(partFloor && insurerQuestion === retrievalAsked ? { partFloor, askTerms } : {}) }));
                }
              }
              const { modelCap, charBudget, minScore } = insurerBudgetFromEnv(env);
              const layTerms = expandLay(insurerQuestion);
              // WHY ranked lines only when own facts do not fully answer (#255 regression; the strict predicate, so room rent and co-pay facets keep them): ranked lines have no floor, so an off-topic question
              // ("home loan EMI", "best hospital in Pune") got a loosely matching quote, and a fully answered one ("illnesses covered immediately",
              // initial wait held) got a war-exclusion quote next to its own fact.
              const rankedWanted = !coveredFor(context.facts, topicsFullyCovered) || beyondFacts;
              const ranked = rankedWanted ? await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: [insurerQuestion, layTerms, overCap ? OVER_CAP_RANKED_TERMS : ''].filter(Boolean).join(' '), rawQuestion: message, topicQuestion: insurerQuestion, limit: Math.max(modelCap, INSURER_RANKED_POOL), mode: 'ranked' }) : [];
              insurerModelLines = selectInsurerModelLinesPerHolding({ holdingIds: perHolding ? [...holdingTags.keys()] : [], floorLines: insurerLines, ranked, modelCap, charBudget, minScore });
              insurerRanked = ranked;
            }
            // #393 F3: admission focus.
            if (env.CHAT_ADMISSION_FOCUS_ENABLED === 'true' && insurerSearched && !wordingPending && !wordingUnavailable && intent !== 'procedure_planning' && !medicalSmuggled(declineMessage) && isAdmissionCoverageAsk(declineMessage)) {
              const illness = admissionIllnessWords(declineMessage).slice(0, 3);
              let named = false;
              for (const word of illness) if ((await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: word, rawQuestion: word, limit: 1, mode: 'ranked' })).length > 0) { named = true; break; }
              if (illness.length > 0 && !named) {
                admissionLines = (await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: INPATIENT_QUERY, limit: 3 })).filter(item => !item.excluded && INPATIENT_LINE.test(item.line)).slice(0, 1);
                const { modelCap } = insurerBudgetFromEnv(env);
                // #679: over two or more holdings the admission line is added on top, so the cap never cuts a holding's only line.
                const merged = [...admissionLines.filter(item => !insurerModelLines.some(other => other.line === item.line)), ...insurerModelLines];
                insurerModelLines = perHolding ? merged : merged.slice(0, Math.max(modelCap, 1));
              }
            }
            // #623 review: the code answers that read the sent insurer lines (listed-condition wait, limit-depends co-pay marks, voluntary co-pay pool)
            // keep reading the lines from before keepWaitRow, so a kept wait row only changes what the model sees, never a code answer.
            const insurerCodeLines = insurerModelLines;
            // R29-2: after the selection and the admission merge, a wait-list row of the question's row topic and its lead are kept inside the same limits.
            if (insurerRanked.length > 0) {
              const { modelCap, charBudget, minScore } = insurerBudgetFromEnv(env);
              // #679: over two or more holdings each holding's first sent line is kept too, so the wait row never drops a holding's only line.
              const holdingFirsts = perHolding ? [...holdingTags.keys()].map(holdingId => insurerModelLines.find(item => item.holdingId === holdingId)).filter(Boolean) : [];
              insurerModelLines = keepWaitRow({ lines: insurerModelLines, ranked: insurerRanked, keep: [...insurerLines, ...admissionLines, ...holdingFirsts], modelCap, charBudget, minScore });
            }

            // Off: the meta event stays here, byte-identical. On: it is sent once the digest step and any fallback call are done, so it can
            // say how the turn was served (retrieval_mode, fallback_reason, model_calls).
            const metaBase = { thread_id: thread.id, intent: CHAT_INTENTS.includes(intent) ? intent : 'unknown' };
            const metaCounts = { facts_available: context.facts.length, open_conflicts: context.conflicts.length };
            if (!digestOn) emit('meta', { ...metaBase, retrieval_mode: mode, ...metaCounts });

            let deterministicBase = deterministicFor({ intent, factKeys, primaryKeys, facts: relevant, conflictKeys, plan, clauses: clauseHits, searchedClauses, awaitingPlan, wordingPending, wordingUnavailable, wordingNotRead, missingTopics, holdingLines, generalWaiting: generalWaitingAsked, insurerSearched, namedKeys, question: asked, topicPhrase: topicPhrase(retrievalAsked) });
            // The own answer, or (nothing of the person's own answers) the insurer's wording as whole sentences.
            const ownEmpty = clauseHits.length === 0 && passages.length === 0;
            const insurerDeterministic = { ...deterministicBase, text: insurerPassageAnswer(insurerLines, { focus: insurerQuoteFocus(asked), question: asked, verdictLead: verdictAsk, tags: policyTags, byHolding: insurerLinesByHolding }), usedFacts: [] };
            // No current chat grant for any ready provider (purpose + recipient + scope) means no model call: the deterministic answer stands (audit F1).
            // Nothing in the wording or the facts speaks to a coverage question: no model call, the fixed unknown answer stands.
            const nothingRelevant = searchedClauses && clauseHits.length === 0 && passages.length === 0 && insurerModelLines.length === 0 && !answersTopic;
            // Without vector passages (no embedding provider or grant), the clause the keyword path picked is the model's wording passage, so a
            // model answer rests on the same printed text the deterministic answer would cite (and is gated like any passage).
            const ownPassages = passages.length > 0 ? passages : clauseHits.map(clause => ({
              id: clause.id, text: clause.window, scope: 'own_pdf', sourceDocumentId: clause.documentId, unredacted: true,
              sourceRef: `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`,
            }));
            // The insurer's lines (public product text, still gated) join the own passages in the same call.
            const insurerPassages = insurerModelLines.map(item => ({
              id: `insurer:${createHash('sha256').update(`${item.chunkId}|${item.line}`).digest('hex').slice(0, 32)}`, text: item.line, scope: 'ida_wording', unredacted: true, line: item,
            }));
            const modelPassages = [...ownPassages, ...insurerPassages];
            // On the insurer-only path the model gets the insurer lines alone: no own fact, so code's framing (the insurer's wording, not your documents) stays true.
            // A procedure turn keeps relevant and plan for the model: the planner answer rests on the person's own facts.
            const insurerOnly = intent !== 'procedure_planning' && ownPassages.length === 0 && insurerPassages.length > 0 && !overCap;
            // Every topic the question names is answered by a stored fact with no open conflict: code answers it, no model call (cost, latency,
            // and the model can only restate the same value). Procedure planning keeps its own path.
            // Gated on the facts the code answer actually cites (a stored fact is not always served, e.g. one without a quote), not on key presence.
            const citedKeys = new Set(deterministicBase.usedFacts.map(fact => fact.factKey));
            const factsAnswerAll = intent !== 'procedure_planning' && deterministicBase.status === 'evidence_found' && primaryKeys.length > 0 && missingTopics.length === 0
              && coveredFor(deterministicBase.usedFacts, topicsFullyCovered) && !primaryKeys.some(key => conflictKeys.has(key)) && !beyondFacts;
            // A coverage yes/no question answered from the household's own facts gets its verdict from code (fact-verdict.js), never from the model. No model call then.
            // WHY these conditions: a decline, a memory or digest answer, or a planner turn already has its own answer; the verdict applies to none of them.
            // A question about one named member (memberPrefix) is decided only from facts of a holding that member is listed on; facts of two holdings never back a Yes or No.
            // #844 T5b: perPolicyAsk is explained at the per-holding verdict below; set here so a member-scoped per-policy ask reads its member's holdings.
            const perPolicyAsk = PER_POLICY_FIRM_ANSWERS && multiHoldingTurn && !verdictAsk && verdictOn() && isPerPolicyCoverQuestion(asked);
            let memberHoldingIds;
            if ((verdictAsk || perPolicyAsk) && memberPrefix) {
              memberHoldingIds = null;
              if (holdingMemberRepository) {
                try {
                  const listed = new Set();
                  for (const holdingId of context.holdingIds) if ((await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members.some(row => row.memberId === memberPrefix.id)) listed.add(holdingId);
                  memberHoldingIds = listed;
                } catch { memberHoldingIds = null; }
              }
            }
            // a8 PR-B C5: a question that names anyone but the asker keeps the self default only when every person word is one member record listed on
            // every policy in scope (member-scope.js). Otherwise the member scope is lost: no Yes, and a No only from a policy-wide printed basis.
            let memberScopeLost = false;
            // #844 T5b round 5: the policies that print a member list without a person the question names; said on that policy's line instead of a benefit answer.
            let memberNotListed = new Set();
            if (personNamed(rawMessage, resolved)) {
              const namedIds = resolvedMemberIds(rawMessage, resolved);
              // The holdings that list every named member; null when they cannot be read (no repository, no fact reading allowed, a failed load).
              let listedAll = null;
              if (namedIds !== null && mayReadFacts && holdingMemberRepository) {
                try {
                  listedAll = new Set();
                  for (const holdingId of context.holdingIds) {
                    const rows = (await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId })).members;
                    if (namedIds.every(id => rows.some(row => row.memberId === id))) listedAll.add(holdingId);
                    else if (namedTurn && rows.length > 0) memberNotListed.add(holdingId);
                  }
                } catch { listedAll = null; memberNotListed = new Set(); }
              }
              if (namedIds === null || listedAll === null || (memberPrefix && !namedIds.includes(memberPrefix.id))) memberScopeLost = true;
              // One member on the existing memberPrefix path: factVerdict scopes by memberHoldingIds; a single policy that does not list her loses the
              // scope for every other rule too (spec wait, voluntary co-pay, PED).
              else if (memberPrefix) memberScopeLost = context.holdingIds.length === 1 && !listedAll.has(context.holdingIds[0]);
              else if (context.holdingIds.length > 0 && context.holdingIds.every(id => listedAll.has(id))) memberHoldingIds = listedAll;
              else memberScopeLost = true;
            }
            // WHY both PR-B signals go into every per-holding call: gateFirmRule reads only the turn's one card verdict, so a mixed turn (Depends on the card)
            // would keep a firm tagged "No." for a negated ask or for a member no policy lists.
            const scopedHoldingIds = memberScopeLost ? null : memberHoldingIds;
            // #844 T5b: with the flag on, a turn over two or more holdings (not narrowed to one named policy) gets its code verdict per holding only
            // (composePerHoldingVerdict): a verdict question on any topic, or a per-policy cover ask ("Which of my policies covers maternity?").
            // WHY no household-wide factVerdict call then: it reads both holdings' facts together, so a Yes or No from it would be one policy's verdict with
            // no policy named. WHY every holding tagged: an untagged holding could not be named on its line, so that turn gets no code verdict at all.
            const verdictTurn = intent !== 'procedure_planning' && holdingLines.length === 0 && memoryAnswer === null && !digestAnswer;
            // #844 T5b round 5: what each policy's own documents say on the topics: its facts, and the clauses this turn found or one search over its own documents finds.
            // One search per policy, because the turn's own search keeps a few clauses over all documents. unknown: clauses of a policy that cannot be told.
            const heldNames = [...planNames.values()].flatMap(entry => [entry.productName, entry.insurerName, ...policyTags.values()]);
            const ownEvidenceOf = async (topics, narrower = []) => {
              const ownerOf = (documentId) => { const owners = [...new Set(context.documents.filter(item => item.documentId === documentId).map(item => item.holdingId))]; return owners.length === 1 && policyTags.has(owners[0]) ? owners[0] : null; };
              const own = new Map(); const unknown = [];
              for (const holdingId of policyTags.keys()) {
                const documents = topics.length > 0 ? context.documents.filter(item => item.holdingId === holdingId && item.own === true) : [];
                const found = documents.length > 0 ? await keywordClauses({ householdId, documents, message: `${topics.map(topic => PRINTED_TOPICS[topic]?.search ?? '').join(' ')} ${asked}` }) : [];
                own.set(holdingId, new Map());
                const conflicted = new Set(context.conflicts.filter(item => item.holdingId === holdingId || item.holdingId == null).map(item => item.factKey));
                const askedRules = RULES_IN(askText(declineMessage)).filter(name => name !== 'exclusion');
                const strict = askedRules.filter(name => !(TOPIC_RULES[RULE_NAMES.indexOf(name)].yieldsTo ?? []).some(other => askedRules.includes(other)));
                for (const topic of topics.length > 0 ? topics : [null]) {
                  const keys = topic === null ? (strict.length > 0 ? strict.flatMap(name => TOPIC_RULES[RULE_NAMES.indexOf(name)].keys) : primaryKeys.length > 0 ? primaryKeys : factKeys) : TOPIC_RULES[RULE_NAMES.indexOf(topic)].keys;
                  const cells = context.facts.filter(fact => keys.includes(fact.factKey) && isPrintedCell(fact, context.places.get(fact.sourceIds?.[0]), { holdingId, conflicted, topic, narrower: narrower.map(item => item.word) }));
                  const clauses = [];
                  for (const clause of [...clauseHits, ...found]) {
                    const owner = ownerOf(clause.documentId);
                    const window = topic === null ? clause.window : ownTopicWindow([topic], clause.window ?? clause.text, { loose: Object.hasOwn(PRINTED_TOPICS, topic) }) ?? (clause.window ? ownTopicWindow([topic], clause.text) : null);
                    if (!window || owner !== null && owner !== holdingId) continue;
                    const list = owner === null ? unknown : clauses;
                    if (!list.some(item => plainText(item.window) === plainText(window))) list.push({ ...clause, window, excluded: isExclusionText(window) });
                  }
                  const named = clauses.filter(clause => topic === null || namesTopic(topic, clause.window));
                  const shown = named.length > 0 ? named.slice(0, 3) : clauses.slice(0, 1);
                  if (cells.length === 0 && shown.length === 0) continue;
                  const lineOf = (facts, clauseList) => buildDeterministicAnswer({ intent: 'policy_question', factKeys: facts.map(fact => fact.factKey), primaryKeys: facts.map(fact => fact.factKey), facts, clauses: clauseList, searchedClauses: clauseList.length > 0 }).text.split('\n').map(line => line.replace(/^- /, ''));
                  const umbrella = cells.some(fact => !narrower.some(item => plainText(context.places.get(fact.sourceIds[0]).quote).toLowerCase().replace(/c-?\s?section|csection|ca?esarean/g, 'caesarean').includes(item.word)));
                  const tag = policyTags.get(holdingId); const bare = line => line.slice(tag.length + 2);
                  own.get(holdingId).set(topic, { facts: cells, clauses: shown, lines: [
                    ...cells.flatMap(fact => lineOf([fact], []).map(line => line.replace(/\(from your policy schedule\)/, `(from your policy schedule, page ${context.places.get(fact.sourceIds[0]).page})`))),
                    ...(cells.length > 0 && umbrella ? narrower.map(item => bare(NO_SEPARATE_LINE(tag, item.name))) : []),
                    ...(shown.length > 0 ? lineOf([], shown) : []),
                    ...(cells.some(fact => shown.some(clause => contradictsCell(fact, clause))) ? [bare(DISAGREE_LINE(tag))] : [])] });
                }
              }
              return { own, unknown };
            };
            const ownClausesOf = async (topics) => {
              const { own } = await ownEvidenceOf(topics);
              return new Map([...own].map(([holdingId, byTopic]) => [holdingId, [...byTopic].flatMap(([topic, mine]) => mine.clauses.filter(clause => topic !== null && namesTopic(topic, clause.window)))]));
            };
            const askTopics = [...new Set(RULES_IN(askText(declineMessage)).filter(name => name !== 'exclusion'))];
            const askLeftover = namedTurn && askRemainder(declineMessage, askTopics, heldNames).length > 0;
            const perHoldingVerdict = PER_POLICY_FIRM_ANSWERS && verdictTurn && (verdictAsk || perPolicyAsk) && namedTurn
              ? composePerHoldingVerdict({ holdingTags: policyTags, askLeftover, notListed: memberNotListed, ownClauses: await ownClausesOf(askTopics), question: asked, topicGroups, facts: context.facts, conflicts: context.conflicts, places: context.places, today: clock().toISOString().slice(0, 10), beyondFacts, memberHoldingIds: scopedHoldingIds, firmAllowed: !askNegated, perPolicyAsk }) : null;
            const codeVerdict = perHoldingVerdict ?? (verdictAsk && verdictTurn && !householdHoldsSeveral
              ? factVerdict({ question: asked, topicGroups, facts: context.facts, conflictKeys, places: context.places, today: clock().toISOString().slice(0, 10), beyondFacts, memberHoldingIds: scopedHoldingIds, firmAllowed: !askNegated }) : null);
            // C05: the person's own schedule prints "Cumulative Bonus: Not Covered" (the extractor stores no fact for it), so that printed row answers a bonus
            // verdict question with No; the insurer's generic wording must not win with a Depends. WHY one holding and own documents only: a row of another policy
            // must not settle this one. WHY the fact check: an own bonus fact above zero next to a "Not Covered" row is two readings of the page, and code does not pick.
            let scheduleRowHit = null;
            if (clauseVerdictOn() && verdictAsk && !codeVerdict && holdingLines.length === 0 && memoryAnswer === null && !digestAnswer && intent !== 'procedure_planning'
              && context.holdingIds.length === 1 && primaryKeys.length > 0 && primaryKeys.every(key => key.startsWith('ncb_'))
              // Review R3: the same turn exclusions as the clause-verdict block below (a case, member-prefixed, conflicting or admission-fallback turn has its own answer).
              && !caseQuestion && !memberPrefix && ![...conflictKeys].some(key => key.startsWith('ncb_')) && !admissionFallback
              && !context.facts.some(fact => fact.factKey.startsWith('ncb_') && fact.sourceTier === 'own_pdf' && fact.value?.bp > 0)) {
              // Review R2c: only the person's own schedule document may back a No. A linked insurer wording document (own: false) is generic text, not this person's printed row.
              const ownDocumentIds = new Set(context.documents.filter(item => item.own === true).map(item => item.documentId));
              const bonusCandidates = ownDocumentIds.size > 0 ? await keywordClauses({ householdId, documents: context.documents, message: 'cumulative bonus no claim bonus' }) : [];
              scheduleRowHit = scheduleNotCoveredRow({ topic: 'bonus', clauses: bonusCandidates.filter(clause => ownDocumentIds.has(clause.documentId)) });
              // Review round 2: a holding can be built from a wording booklet upload, so "own" is not enough; the row must come from a policy_schedule document.
              if (scheduleRowHit) {
                let kind = null;
                try { kind = typeof holdingRepository?.holdingDocument === 'function' ? (await holdingRepository.holdingDocument({ householdId, documentId: scheduleRowHit.documentId }))?.documentKind ?? null : null; } catch { kind = null; }
                if (kind !== 'policy_schedule') scheduleRowHit = null;
              }
              if (scheduleRowHit) {
                // The row is the wording evidence the card shows (guard C9 needs the shown clause to contain the row), so it replaces the keyword picks.
                clauseHits = [{ ...scheduleRowHit, window: scheduleRowHit.clause, documentKind: 'policy_schedule' }];
                // C05 round 5: the body quotes only the schedule row, so every number in it is in the shown source.
                deterministicBase = deterministicFor({ intent, factKeys, primaryKeys, facts: relevant, conflictKeys, plan, clauses: clauseHits, searchedClauses, awaitingPlan, wordingPending, wordingUnavailable, wordingNotRead, missingTopics, holdingLines, generalWaiting: generalWaitingAsked, insurerSearched, namedKeys, question: asked, topicPhrase: topicPhrase(retrievalAsked) });
              }
            }
            // F2b (C08): a named procedure on the printed specified-wait list, one held specific-disease wait and a start date give a Depends lead with the covered-from
            // date (never a clarify card). Every gate below must hold; any doubt leaves today's answer. The verdict is only ever `depends`: a waiting period never gives a code No.
            let specLead = null;
            let specLeadRow = null;
            let specLeadFact = null;
            const specCondition = COVERAGE_ASK.test(declineMessage) ? askedListedCondition(declineMessage) : null;
            const specHeld = specCondition ? context.facts.find(fact => fact.factKey === 'waiting_specific' && ['extracted_unverified', 'reviewed_reference', 'user_confirmed'].includes(fact.status) && typeof fact.sourceIds?.[0] === 'string') : null;
            const specHeldPage = specHeld ? context.places.get(specHeld.sourceIds[0])?.page : null;
            if (specCondition && specHeld && Number.isInteger(specHeldPage) && !codeVerdict && holdingLines.length === 0 && memoryAnswer === null && !digestAnswer && intent !== 'procedure_planning'
              && context.holdingIds.length === 1 && !(pedContext?.leadLines?.length > 0) && !conflictKeys.has('waiting_specific') && !pedNoLeadBlocked(declineMessage, [specCondition.label, ...specCondition.asked])) {
              const todayIso = clock().toISOString().slice(0, 10);
              // Start date: the one named member's confirmed insured-since date (continuity), else the policy start. A named person whose row cannot be read gives no lead,
              // because the policy start could then overstate the wait (continuity from an earlier policy would end it sooner).
              let startIso = null; let startBasis = null;
              const personNamed = resolved.hits.length > 0 || resolved.ambiguous;
              if (personNamed) {
                const [onlyHit] = resolved.hits;
                if (membersLoaded && holdingMemberRepository && !resolved.ambiguous && resolved.hits.length === 1 && typeof onlyHit.memberId === 'string') {
                  try {
                    const { members: holdingRows } = await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId: context.holdingIds[0] });
                    const memberRow = holdingRows.find(row => row?.state === 'confirmed' && row.memberId === onlyHit.memberId && typeof row.insuredSince === 'string');
                    if (memberRow) { startIso = memberRow.insuredSince; startBasis = `${labelOfRelation(onlyHit.relation)}'s insured-since date`; }
                  } catch { startIso = null; }
                }
              } else {
                const servedFact = key => context.facts.find(fact => fact.factKey === key && ['extracted_unverified', 'reviewed_reference', 'user_confirmed'].includes(fact.status) && typeof fact.sourceIds?.[0] === 'string');
                const startFact = servedFact('start_date');
                const periodFact = servedFact('policy_period');
                startIso = (typeof startFact?.value?.iso === 'string' ? startFact.value.iso : null) ?? (typeof periodFact?.value?.startIso === 'string' ? periodFact.value.startIso : null);
                startBasis = startIso ? 'your policy start date' : null;
                // Review R5: with no person named the policy start is only safe when no insured person has continuity from before it (a renewed policy lists members
                // insured since an earlier date, whose wait ends sooner). A lead needs at least one confirmed row, every confirmed row with a readable insured-since date
                // on or after the policy start, and no row of any state dated earlier.
                if (startIso) {
                  let continuityKnownAbsent = false;
                  if (holdingMemberRepository) {
                    try {
                      const { members: holdingRows } = await holdingMemberRepository.list({ householdId, adultId: principal.adultId, holdingId: context.holdingIds[0] });
                      const iso = value => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
                      const rows = Array.isArray(holdingRows) ? holdingRows : [];
                      const confirmed = rows.filter(row => row?.state === 'confirmed');
                      continuityKnownAbsent = confirmed.length > 0
                        && confirmed.every(row => iso(row.insuredSince) !== null && iso(row.insuredSince) >= startIso)
                        && !rows.some(row => iso(row?.insuredSince) !== null && iso(row.insuredSince) < startIso);
                    } catch { continuityKnownAbsent = false; }
                  }
                  if (!continuityKnownAbsent) { startIso = null; startBasis = null; }
                }
              }
              // Round 3 (C08): a declared condition linked to the question and still in its PED wait must not be shown an earlier date: the lead names the later one.
              const later = (pedContext?.waiting ?? []).reduce((best, item) => (!best || item.coveredFrom > best.coveredFrom ? item : best), null);
              const candidate = startIso ? specifiedWaitVerdict({ label: specCondition.label, heldFact: specHeld, startIso, startBasis, today: todayIso, later }) : null;
              const daysToCover = candidate ? (Date.parse(candidate.coveredFrom) - Date.parse(todayIso)) / 86400000 : 0;
              if (candidate && daysToCover > PED_NO_LEAD_MIN_DAYS) {
                const { printed, tiers } = await printedListedWaitRow({ insurerWording, householdId, holdingIds: context.holdingIds, condition: specCondition, heldPage: specHeldPage });
                if (printed && !tiers) { specLead = candidate; specLeadRow = printed; specLeadFact = specHeld; }
              }
            }
            // WHY YES_NO_OPENER: a yes/no ask ("Will my planned knee surgery be cashless?", "Is it covered under cashless?") wants a verdict on this
            // treatment, not the claim-process facts alone; it keeps today's path even when the verdict flag is off or its matcher misses the shape.
            const YES_NO_OPENER = /^\s*(?:is|are|was|will|would|does|do|did|can|could|shall|should|am|has|have)\b/i;
            // WHY CLAIM_LEAD_TERMS: every content word must be a claim, planning, procedure, family or time word; any other word means the question asks
            // something the claim facts do not answer, so the model path stays. Closed whole terms, never prefixes.
            const CLAIM_LEAD_TERMS = new Set(['cashless', 'reimbursement', 'reimburs', 'pre', 'authorisation', 'preauthorisation', 'process', 'file', 'make', 'notify', 'plann', 'schedul', 'book', 'upcom', 'admitt', 'admission', 'hospitalisation', 'surgery', 'operation', 'procedur', 'cataract', 'knee', 'jointreplacement', 'hernia', 'son', 'daughter', 'dad', 'mum', 'mother', 'father', 'mummy', 'papa', 'wife', 'husband', 'spous', 'we', 'tomorrow', 'next', 'week', 'month', 'liye', 'kais', 'milega']);
            const claimLeadWords = text => { const terms = contentTerms(text); return terms.length > 0 && terms.every(term => CLAIM_LEAD_TERMS.has(term)); };
            // #740 OPEN-6: with the model on, a planned-procedure claim-process ask takes the insurer-only path, which sends the model no
            // household facts and lets it lead the answer; the household's own claim facts were dropped. When the code answer already cites
            // the asked claim fact, code owns the lead and no model call is made.
            const claimLead = intent === 'claim_process' && procedure === null && primaryKeys.length > 0 && CLAIM_PROCESS_KEYS.includes(primaryKeys[0]) && citedKeys.has(primaryKeys[0])
              && deterministicBase.status === 'evidence_found' && !CLAIM_PROCESS_KEYS.some(key => conflictKeys.has(key)) && !verdictAsk && !limitYesNoAsk && ![asked, message, declineMessage].some(text => YES_NO_OPENER.test(String(text ?? ''))) && !medicalSmuggled(declineMessage)
              && !digestAnswer && !codeVerdict && !scheduleRowHit && !specLead && holdingLines.length === 0 && memoryAnswer === null && admissionLines.length === 0 && !overCap
              && claimLeadWords(asked) && claimLeadWords(message) && primaryKeys.filter(key => !CLAIM_PROCESS_KEYS.includes(key)).every(key => citedKeys.has(key)) && context.holdingIds.length <= 1;
            // #740 live check 2026-12-20: on a planned-claim ask ("planned knee surgery next month, cashless or reimbursement?") the specified-wait lead
            // answered alone and the cashless/reimbursement half went unanswered. The wait lead stays first and unchanged; code adds the claim part
            // (own claim facts, else one insurer line naming the cashless route, else a fixed not-found line). The gate: specLead fired, claim-process intent with no named
            // procedure, claim key first and no claim-key conflict, no yes/no opener, no medical smuggling, every content word a claim word, one policy, not an over-cap ask.
            const claimAfterWait = Boolean(specLead) && intent === 'claim_process' && procedure === null && primaryKeys.length > 0 && CLAIM_PROCESS_KEYS.includes(primaryKeys[0])
              && !CLAIM_PROCESS_KEYS.some(key => conflictKeys.has(key)) && ![asked, message, declineMessage].some(text => YES_NO_OPENER.test(String(text ?? ''))) && !medicalSmuggled(declineMessage)
              && claimLeadWords(asked) && claimLeadWords(message) && context.holdingIds.length <= 1 && !overCap;
            let claimWaitText = null; let claimWaitFacts = []; let claimWaitLines = [];
            if (claimAfterWait) {
              const claimKeys = CLAIM_PROCESS_KEYS.filter(key => primaryKeys.includes(key));
              const claimOnly = buildDeterministicAnswer({ intent, factKeys: claimKeys, primaryKeys: claimKeys, facts: relevant, conflictKeys, plan: null, clauses: [], searchedClauses: false, awaitingPlan: false, wordingPending: false, wordingUnavailable: false, wordingNotRead: false, missingTopics: [], holdingLines, generalWaiting: false, insurerSearched: false, namedKeys, question: asked, topicPhrase: topicPhrase(retrievalAsked) });
              const held = claimOnly.usedFacts.filter(fact => CLAIM_PROCESS_KEYS.includes(fact.factKey));
              if (claimOnly.status === 'evidence_found' && held.some(fact => fact.factKey === 'cashless_non_network')) { claimWaitText = claimOnly.text; claimWaitFacts = claimOnly.usedFacts; }
              else if (insurerWording) {
                let found = [];
                try { found = await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: 'cashless reimbursement network hospital pre-authorisation claim', limit: 3 }); } catch { found = []; }
                claimWaitLines = found.filter(item => !item.excluded && !item.addOn && !item.conditional && !item.variantPage && claimRouteLine(String(item.line ?? ''))).slice(0, 1);
                if (claimWaitLines.length > 0) claimWaitText = insurerPassageAnswer(claimWaitLines, { focus: ['cashless', 'reimbursement'], question: asked, verdictLead: false, tags: policyTags }).replace(INSURER_SOURCE_LINE, INSURER_AND_OWN_SOURCE_LINE);
              }
              if (claimWaitText === null) claimWaitText = CLAIM_AFTER_WAIT_NOT_FOUND;
            }
            let model = null;
            let text; let answerSource; let usedFacts; let assistantMeta; let sources; let status; let factIds; let guarded;
            if (digestAnswer) {
              ({ text, status, sources, usedFacts, factIds, guarded, assistantMeta, answerSource } = digestAnswer);
              model = digestAnswer.model;
            } else {
              model = !codeVerdict && !scheduleRowHit && !specLead && !factsAnswerAll && !claimLead && !nothingRelevant && !fallbackSkipped && !generalWaiting && holdingLines.length === 0 && (context.facts.length > 0 || modelPassages.length > 0)
                ? await (stage('model'), answerFromBundle({
                  env, gateway, authorize: chatAuthorizer({ householdId, adultId: principal.adultId }), loadKnownIdentifiers, onEvent, householdId, context, intent,
                  questionTexts: { raw: rawMessage, asked, canonical: route?.canonical || null, decline: declineMessage, earlier: history.filter(turn => turn.role === 'user').flatMap(turn => [turn.text, withRelationWords(resolveMembers(turn.text, members).tokenised)]) },
                  askedKeys: primaryKeys, namedKeys: topicGroups.flatMap(group => group.keys), droppedKeys: context.droppedKeys, holdingTags, passageCount: modelPassages.length, yesNoAsk: verdictAsk || limitYesNoAsk,
                  beyondFacts: Boolean(beyondFacts || overCap || caseQuestion || memoryAnswer !== null), memberNamed: resolved.hits.length > 0 || resolved.ambiguous, membersLoaded,
                  startedAt, deadlineAt: state.deadlineAt, reserves: { answerCallMs: WORDING_WAIT_RESERVE_MS, codeMs: MODEL_ANSWER_RESERVE_MS }, signal,
                  // A refused bundle call was still paid for: its tokens and cost join the turn's.
                  onSpent: meta => { digestSpent = { tokensIn: (digestSpent?.tokensIn ?? 0) + (meta.tokensIn ?? 0), tokensOut: (digestSpent?.tokensOut ?? 0) + (meta.tokensOut ?? 0), costUsd: (digestSpent?.costUsd ?? 0) + (meta.costUsd ?? 0) }; },
                })) ?? await modelAnswer({ householdId, adultId: principal.adultId, message: asked, history: modelHistory, context, relevant: insurerOnly ? [] : relevant, plan: insurerOnly ? null : plan, passages: modelPassages, startedAt, signal, deadlineAt: state.deadlineAt, membersLoaded }) : null;
              // An answer that cites only facts of another topic is not served: the code answer stands (the call still cost tokens, so its meta rides on the failure).
              if (model && !model.failed && citesOnlyOffTopicFacts({ answersTopic, primaryKeys, usedFacts: model.usedFacts, usedChunks: model.usedChunks })) {
                model = { failed: 'off_topic_citation', calls: model.calls, meta: model.meta };
              }
              // #844 T5b release rule: a turn of a household that holds two or more policies never serves model prose, also when the question named one of them. WHY no word list or name check: a word
              // list misses paraphrases ("takes care of the delivery"), and a prose that names a policy can still give it the other one's term. The code answer,
              // tagged per policy, stands; where that text does not name every policy, code writes one line per policy below (composePerPolicyLines).
              // Same failure reason as the digest path's naming check (chat-turn-outcome.js lists it), so no new reason joins the closed lists.
              if (householdHoldsSeveral && model && !model.failed) model = { failed: 'cross_holding_citation', calls: model.calls, meta: model.meta };

              // One variable decides which side shows: the text, the sources and the guard's evidence all read it (a text on one side and evidence on the other would
              // be checked against the wrong wording).
              // The model read the lines and found no answer: code does not override that with a quote dump or an off-question fact (dev: 0/46 correct).
              // A provider failure or an answer that cites nothing is not that verdict: those keep the quote fallback below.
              // A procedure turn with plan checks answers from the planner; the insurer's wording is added after it, never in place of it.
              const planKept = intent === 'procedure_planning' && (plan?.checks.length ?? 0) > 0;
              const modelSaidUnknown = model?.failed === 'model_unknown' && (model.calls ?? 0) > 0;
              let showInsurerDeterministic = !scheduleRowHit && insurerLines.length > 0 && ownEmpty && (!modelSaidUnknown || intent === 'procedure_planning');
              text = showInsurerDeterministic ? insurerDeterministic.text : deterministicBase.text;
              answerSource = 'deterministic';
              usedFacts = showInsurerDeterministic ? [] : deterministicBase.usedFacts;
              if (codeVerdict) { text = codeVerdict.text; usedFacts = codeVerdict.factsUsed; showInsurerDeterministic = false; }
              if (claimLead) { text = deterministicBase.text; usedFacts = deterministicBase.usedFacts; showInsurerDeterministic = false; }
              let usedChunks = [];
              assistantMeta = {};
              // A model answer that rests on nothing it was given is not served. On the insurer-only path it must cite an insurer line and must not call that text
              // the household's own; with an own passage in the call it must cite something.
              const citesInsurer = model && !model.failed && insurerPassages.some(item => model.usedChunks.includes(item.id));
              const citesOwn = model && !model.failed && (model.usedFacts.length > 0 || ownPassages.some(item => model.usedChunks.includes(item.id)));
              // A model text that is only a yes/no word has no body to show after the code lead: it counts as resting on nothing, so the deterministic text stands.
              const modelVerdictWordOnly = (verdictAsk || limitYesNoAsk) && model && !model.failed && VERDICT_WORD_ONLY.test(String(model.text ?? '').trim());
              const modelRestsOnNothing = modelVerdictWordOnly || model && !model.failed && insurerPassages.length > 0 && restsOnNothing({ citesInsurer, citesOwn, text: model.text });
              if (model && !model.failed && !modelRestsOnNothing) {
                text = model.text; answerSource = 'model'; usedFacts = model.usedFacts; usedChunks = model.usedChunks; showInsurerDeterministic = false;
                // The model never leads with a verdict: a leading yes or no word is removed, and the code lead (always Depends for a model answer) is added by the card builder. Limit questions are stripped too (R28-1).
                if (verdictAsk || limitYesNoAsk) text = stripLeadingYesNo(text);
                // Code frames an answer that rests on the insurer's wording; the model never calls it the household's document.
                if (citesInsurer) text = insurerModelAnswer(text, { withOwn: citesOwn || planKept });
                assistantMeta = { ...model.meta, redactedPromptHash: model.redactedPromptHash };
              } else if (model?.failed) {
                assistantMeta = { modelStatus: model.failed, ...(model.errorClass ? { modelErrorClass: model.errorClass } : {}) };
                try { onEvent?.({ event: 'chat_model_failed', code: model.errorCode ?? model.errorClass ?? model.failed, ...(model.schemaField ? { schemaField: model.schemaField } : {}), ...(Number.isInteger(model.calls) && model.calls >= 1 ? { attempt: model.calls } : {}), latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
              }
              // A paid call still ran: its usage and cost are kept on the stored turn.
              else if (modelRestsOnNothing) assistantMeta = { ...model.meta, redactedPromptHash: model.redactedPromptHash, modelStatus: 'no_citation' };
              // G5: the model was asked (with the insurer's lines beside the person's own passages) and gave no answer the code accepts; the insurer's lines answer in code
              // instead of a weak own schedule row. A turn that never asked a model keeps the own deterministic answer.
              if (!codeVerdict && answerSource === 'deterministic' && insurerLines.length > 0 && !showInsurerDeterministic && model && !modelSaidUnknown && (model.failed || modelRestsOnNothing)) {
                showInsurerDeterministic = true; text = insurerDeterministic.text; usedFacts = [];
              }
              // FIX-N036 (#400): an "apply" question where the model cited one side of a rule the insurer's wording prints both ways (apply-sides.js). Code shows
              // both printed lines instead of the model's one-sided text. Insurer-only answers only: a model answer that also rests on the person's own facts keeps them.
              const applySides = answerSource === 'model' && citesInsurer && !citesOwn && !codeVerdict && !planKept && holdingLines.length === 0
                ? oneSidedApply({ question: asked, cited: insurerPassages.filter(item => usedChunks.includes(item.id)).map(item => item.line), shown: insurerPassages.filter(item => !usedChunks.includes(item.id)).map(item => item.line) }) : null;
              // WHY applySides.focus: each quote is cut around the words that say the rule applies or not and what it applies to, not only the topic words.
              const applyFocus = applySides ? [...insurerQuoteFocus(asked), ...applySides.focus] : [];
              // WHY the quote check: a long line cut to the quote limit can lose the very words that say the rule applies or not (a cut before "will not be
              // applicable"). Code then shows nothing it cannot quote whole, and the model answer stays as today.
              if (applySides && applySides.lines.every(item => applySide(quoteAround(item.line, applyFocus).quote) === applySide(item.line))) {
                text = insurerPassageAnswer(applySides.lines, { focus: applyFocus, question: asked, verdictLead: verdictAsk, tags: policyTags });
                answerSource = 'deterministic'; usedFacts = []; usedChunks = []; showInsurerDeterministic = true; insurerLines = applySides.lines;
              }
              // Model said unknown: the fixed not-found text, built by code from code-owned topic names only (W4). With no insurer line and no partial fact, an own clause hit stays as it is; when the decline shows, no clause is listed as its source. Procedure turns keep the planner text instead.
              let declinedAfterUnknown = false;
              // D-02 (b): the model said unknown, but the EXCL9 clause rule reads a verdict from a printed line the no-model path would show; code keeps that verdict and line (same answer as with no model) instead of the not-found text. No clause hit: the decline stands.
              let keptAfterUnknown = null;
              if (modelSaidUnknown && verdictAsk && clauseVerdictOn() && intent !== 'procedure_planning' && answerSource === 'deterministic' && !codeVerdict && !scheduleRowHit && !specLead && !claimLead
                && memoryAnswer === null && holdingLines.length === 0 && !caseQuestion && !memberPrefix && context.holdingIds.length <= 1 && !overCap && !admissionFallback && admissionLines.length === 0
                && insurerLines.length > 0 && ownEmpty && !context.facts.some(fact => primaryKeys.includes(fact.factKey)) && !primaryKeys.some(key => conflictKeys.has(key))) {
                keptAfterUnknown = clauseVerdict({ question: asked, message,
                  evidence: insurerLines.slice(0, 2).map(item => ({ text: item.line, page: item.page, tier: 'ida_wording', addOn: item.addOn === true, conditional: item.conditional === true })),
                  context: [...modelPassages.map(item => ({ text: item.scope === 'ida_wording' ? item.line.line : item.text, excluded: item.line?.excluded === true, addOn: item.line?.addOn === true })),
                    ...insurerLines.map(item => ({ text: item.line, excluded: item.excluded === true, addOn: item.addOn === true }))],
                  excl08Filler: env.CHAT_EXCL08_FILLER_ENABLED === 'true', topicCore: env.CHAT_TOPIC_CORE_ENABLED === 'true' });
                if (keptAfterUnknown) { showInsurerDeterministic = true; text = insurerDeterministic.text; usedFacts = []; }
              }
              if (!keptAfterUnknown && intent !== 'procedure_planning' && answerSource === 'deterministic' && modelSaidUnknown && ((insurerLines.length > 0 && (!someHoldingAnswersAll || beyondFacts)) || (usedFacts.length > 0 && !someHoldingAnswersAll))) {
                const decline = buildDeterministicAnswer({ intent, factKeys, primaryKeys, facts: [], conflictKeys, plan: null, clauses: [], searchedClauses, awaitingPlan, wordingPending, wordingUnavailable, wordingNotRead, missingTopics, holdingLines, generalWaiting: false, insurerSearched: true, namedKeys });
                text = decline.text; usedFacts = []; showInsurerDeterministic = false; declinedAfterUnknown = true;
              }
              // P1: the model found nothing, but code holds a reviewed or confirmed specific-disease wait and the question names a listed condition. When the
              // insurer's wording prints that condition on the wait's own page or the next one, code answers with the held wait and shows the printed line,
              // instead of the not-found text. The held fact says one wait applies to the whole list; the printed line is the list membership.
              if (declinedAfterUnknown && !verdictAsk && !codeVerdict && holdingLines.length === 0 && primaryKeys.length === 1 && primaryKeys[0] === 'waiting_specific') {
                const condition = askedListedCondition(declineMessage);
                const held = deterministicBase.usedFacts.find(fact => fact.factKey === 'waiting_specific' && ['reviewed_reference', 'user_confirmed'].includes(fact.status));
                const heldPage = held ? context.places.get(held.sourceIds[0])?.page : null;
                if (condition && held && Number.isInteger(heldPage)) {
                  // P1 tier guard (inside the helper): a list split into tiers ("24/36 months", "ii. 36 Months waiting period") on the held page or the next one means one held
                  // wait may not apply to this row, so code keeps the not-found text.
                  const { printed, tiers } = await printedListedWaitRow({ insurerWording, householdId, holdingIds: context.holdingIds, condition, heldPage });
                  if (printed && !tiers) {
                    text = `${listedWaitLead(condition.label)}\n\n${deterministicBase.text}`; usedFacts = deterministicBase.usedFacts; declinedAfterUnknown = false;
                    insurerLines = [printed]; showInsurerDeterministic = true;
                  }
                }
              }
              // F2b: the code specified-wait lead replaces the body; the printed list row is the wording evidence (as P1 shows it).
              if (specLead) {
                text = specLead.text; usedFacts = [specLeadFact]; insurerLines = [specLeadRow]; showInsurerDeterministic = true;
                if (claimAfterWait && claimWaitText) { text = `${text}\n\n${CLAIM_AFTER_WAIT_LEAD}\n${claimWaitText}`; usedFacts = [specLeadFact, ...claimWaitFacts.filter(fact => fact !== specLeadFact)]; insurerLines = [specLeadRow, ...claimWaitLines]; }
                status = 'evidence_found'; answerSource = 'deterministic';
              }
              // Planner answer kept: the code text stays whatever the model did (off, failed, no citation, unknown) and the insurer quote block follows it.
              // The own-and-insurer source line is used because the answer rests on the person's own facts as well as the wording.
              // #393 F3a: listed specific-wait condition.
              const listed = env.CHAT_ADMISSION_FOCUS_ENABLED === 'true' && (declinedAfterUnknown || (!showInsurerDeterministic && usedFacts.length === 0 && clauseHits.length === 0)) && answerSource === 'deterministic' && !codeVerdict && holdingLines.length === 0 && model && factKeys.every(key => key.startsWith('waiting_')) ? listedConditionWait({ question: declineMessage, lines: insurerCodeLines }) : null;
              if (listed) {
                text = `${listedWaitLead(listed.label)}\n\n${insurerPassageAnswer(listed.lines, { focus: listed.focus, question: asked, verdictLead: verdictAsk, tags: policyTags })}`; usedFacts = []; declinedAfterUnknown = false;
                showInsurerDeterministic = true; insurerLines = listed.lines; admissionFallback = true;
              }
              // #393 F3 fallback: the model did not answer an admission question for an unnamed illness; code quotes the in-patient line.
              if (admissionLines.length > 0 && answerSource === 'deterministic' && !codeVerdict && !specLead && holdingLines.length === 0) {
                text = `${ADMISSION_LEAD}\n\n${insurerPassageAnswer(admissionLines, { focus: [], question: asked, verdictLead: verdictAsk, tags: policyTags })}`; usedFacts = []; declinedAfterUnknown = false;
                showInsurerDeterministic = true; insurerLines = admissionLines; admissionFallback = true;
              }
              // #393 F4: an over-cap bill turn the model did not answer keeps the held facts and the insurer's restoration/bonus lines, never the not-found text.
              if (overCap && answerSource === 'deterministic' && !codeVerdict && deterministicBase.usedFacts.length > 0) {
                text = `${OVER_CAP_LEAD}\n\n${deterministicBase.text}`; usedFacts = deterministicBase.usedFacts; declinedAfterUnknown = false;
                showInsurerDeterministic = insurerLines.length > 0;
                if (showInsurerDeterministic) text = `${text}\n\n${insurerDeterministic.text.replace(INSURER_SOURCE_LINE, INSURER_AND_OWN_SOURCE_LINE)}`;
              }
              if (planKept && answerSource === 'deterministic') {
                text = deterministicBase.text; usedFacts = deterministicBase.usedFacts; declinedAfterUnknown = false;
                showInsurerDeterministic = insurerLines.length > 0;
                if (showInsurerDeterministic) text = `${text}\n\n${insurerDeterministic.text.replace(INSURER_SOURCE_LINE, INSURER_AND_OWN_SOURCE_LINE)}`;
              }
              // VQ1: a model answer to a limit question ("Is there a limit on room rent?", "Does a co-payment apply?") that opens with no yes or no of its own and
              // cites an insurer line leaving the answer to the schedule, the plan or the zone/tier gets the code Depends lead and a code-written reason. Code never adds
              // a Yes or No here; a model text that already opens with yes or no keeps today's answer.
              // Q257 Q7-U: the model said unknown on a co-payment question, but a line sent to it about co-payment defers to the schedule, a named plan or a
              // zone/tier: code shows that line with the same Depends lead and reason as L1, instead of the not-found text. Never a Yes or No.
              let limitUnknown = null;
              // WHY both shapes: with insurer floor lines the unknown turn takes the decline branch above; with none, the not-found text is the
              // deterministic base (no fact, no shown line). Either way nothing else is shown.
              const notFound = declinedAfterUnknown || (modelSaidUnknown && insurerLines.length === 0 && usedFacts.length === 0 && !showInsurerDeterministic);
              const copayFallback = notFound || (answerSource === 'deterministic' && showInsurerDeterministic && !declinedAfterUnknown && usedFacts.length === 0);
              if (env.CHAT_LIMIT_DEPENDS_ENABLED === 'true' && copayFallback && answerSource === 'deterministic' && !verdictAsk && !codeVerdict && !caseQuestion
                && !memberPrefix && holdingLines.length === 0 && memoryAnswer === null && isLimitAsk(asked) === 'copay') {
                const marked = insurerCodeLines.filter(item => !item.excluded && !item.addOn && limitDependsReason([item.line], { topic: 'copay' }) !== null);
                const hit = marked.length > 0 ? limitDependsReason(marked.map(item => item.line), { topic: 'copay' }) : null;
                if (hit) {
                  const shown = marked.filter(item => limitDependsReason([item.line], { topic: 'copay' }).kind === hit.kind).slice(0, 2);
                  limitUnknown = hit; insurerLines = shown; showInsurerDeterministic = true; declinedAfterUnknown = false; usedFacts = [];
                  text = `${hit.reason}\n\n${insurerPassageAnswer(shown, { focus: insurerQuoteFocus(asked), question: asked, verdictLead: false, tags: policyTags })}`;
                }
              }
              let perPolicyLines = null;
              // #844 T5b round 5: a turn over named policies whose text would be insurer quotes, own clauses or refused model prose, or that asks about a printed benefit: code answers
              // each policy from itself (composePerPolicyLines). For a printed benefit it reads the person's own words and the documents only, never the model's outcome, so the
              // answer is the same with the model up, down or off.
              // A "which plan pays" ask read as planning, with no wait, limit or co-payment to check, is answered per policy too, not with one "cannot compare" sentence.
              const emptyPlan = intent === 'procedure_planning' && holdingLines.length === 0 && memoryAnswer === null && !digestAnswer && plan !== null && (plan?.checks ?? []).length === 0;
              if (namedTurn && (verdictTurn || emptyPlan) && !codeVerdict && !scheduleRowHit && !specLead && !claimLead && !keptAfterUnknown && !listed && answerSource === 'deterministic' && !planKept && !overCap && !admissionFallback && !limitUnknown) {
                // A medical, medicine or product ask beside a benefit word gets no benefit line: the plain code answer stands. The existing matchers read each part on its own, because
                // the policy words of the other part hide the ask from them.
                const askParts = declineMessage.split(/(?<=[.?!])\s+|\s+(?:and|aur)\s+/i);
                const adviceAsk = asksToAct(declineMessage) || askParts.length > 1 && askParts.some(part => part.trim() !== '' && (scopeDeclineHere(part.replace(/\bclaims?\b/gi, ' ')) === 'medical_advice' || SAFE_TO_STOP_ASK.test(part) || MEDICINE_ASK.test(part)));
                const readable = Boolean(insurerWording) && !wordingPending && !wordingUnavailable;
                const printedAsk = adviceAsk ? [] : printedTopicsAsked(declineMessage);
                const everyNamed = [...policyTags.values()].every(tag => text.split('\n').some(line => line.replace(/^Depends - check with your insurer\. /, '').startsWith(`${tag}: `)));
                if (adviceAsk) { if (showInsurerDeterministic) { text = deterministicBase.text; usedFacts = deterministicBase.usedFacts; showInsurerDeterministic = false; } }
                else if (printedAsk.length > 0 || memberNotListed.size > 0 || showInsurerDeterministic || clauseHits.length > 0 || usedFacts.length > 0 || !everyNamed) {
                  // "Cardiac ambulance" names a treatment word, so it is no plain ask on ambulance; its umbrella fact still needs the "no separate line" sentence.
                  const narrower = narrowerBenefits(declineMessage, printedAsk.length > 0 ? printedAsk : RULES_IN(askText(declineMessage)).filter(name => Object.hasOwn(PRINTED_TOPICS, name)), heldNames);
                  const words = narrower.map(item => item.word);
                  const treatments = treatmentsIn(declineMessage);
                  const { own, unknown } = await ownEvidenceOf(printedAsk, narrower);
                  const read = (holdingId, question) => insurerWording.linesFor({ householdId, holdingIds: [holdingId], question, limit: PRINTED_LINES_READ, mode: 'ranked' });
                  // F2: a short exclusion ("Homeopathy is not payable.") is under the reader's line length, so it is taken from the clause text that follows a line already read.
                  const shortExclusions = async (holdingId, anchors, fits) => {
                    const found = [];
                    for (const item of anchors.slice(0, SHORT_LINE_ANCHORS)) {
                      const holds = sentence => { const line = plainText(sentence); return line.split(' ').length < 6 && /\.$/.test(line) && isExclusionText(line) && fits(line) && !found.some(other => other.line === line); };
                      let hit = null;
                      try { hit = await insurerWording.quoteWithValue?.({ householdId, holdingId, quote: item.line, page: item.page, holds }) ?? null; } catch { hit = null; }
                      if (hit) found.push({ ...item, line: plainText(hit.quote), page: hit.page, excluded: true });
                    }
                    return found;
                  };
                  const anchorsOf = async (holdingId, lines) => (lines.length > 0 ? lines : await read(holdingId, 'covered payable expenses charges treatment'));
                  let printed = null; const mentioned = new Set(); const beside = new Map([...policyTags.keys()].map(holdingId => [holdingId, new Map()]));
                  if (printedAsk.length > 0) {
                    printed = new Map(printedAsk.map(topic => [topic, new Map()]));
                    for (const topic of printedAsk) for (const holdingId of policyTags.keys()) {
                      if (!readable || unknown.length > 0 || own.get(holdingId)?.has(topic) && narrower.length === 0) continue;
                      const lines = await read(holdingId, PRINTED_TOPICS[topic].search);
                      const short = await shortExclusions(holdingId, await anchorsOf(holdingId, lines), line => topicLineKind(topic, { line }, words) === 'quote');
                      const picked = pickTopicLines(topic, [...short, ...lines], words);
                      printed.get(topic).set(holdingId, picked);
                      if (narrower.length > 0) beside.get(holdingId).set(topic, picked.quotes);
                    }
                  } else if (readable) {
                    // No printed benefit was asked. A treatment's own line is quoted; where the search found no line, "not read" is said only when no line of the wording holds the asked word.
                    const asks = [...new Set([...treatments, ...askRemainder(declineMessage, [], heldNames).filter(word => word.length >= 4 && !COMPARING_WORDS.has(word))])];
                    if (asks.length > 0 && unknown.length === 0) for (const holdingId of policyTags.keys()) {
                      const mine = own.get(holdingId)?.has(null); const shownLines = insurerLinesByHolding?.get(holdingId) ?? [];
                      if (treatments.length === 0 && (mine || shownLines.length > 0)) continue;
                      const found = await read(holdingId, asks.join(' '));
                      const short = treatments.length > 0 ? await shortExclusions(holdingId, await anchorsOf(holdingId, found), line => answersTreatment(line, treatments)) : [];
                      // A question on two topics ("maternity, and does my room rent fit") still gets the printed benefit's own lines where the policy has nothing else to show.
                      const benefit = [];
                      if (!mine && shownLines.length === 0) for (const topic of new Set(RULES_IN(askText(declineMessage)).filter(name => Object.hasOwn(PRINTED_TOPICS, name)))) {
                        const picked = pickTopicLines(topic, await read(holdingId, PRINTED_TOPICS[topic].search), narrowerBenefits(declineMessage, [topic], heldNames).map(item => item.word));
                        benefit.push(...picked.quotes); if (picked.mentioned) mentioned.add(holdingId);
                      }
                      const answering = [...short, ...benefit, ...found.filter(item => Number.isInteger(item.page) && item.page > 0 && answersTreatment(item.line, treatments))].slice(0, PRINTED_LINES_SHOWN);
                      if (mine) beside.get(holdingId).set(null, answering);
                      else if (answering.length > 0) { own.get(holdingId).set(null, { facts: [], clauses: [], lines: [] }); beside.get(holdingId).set(null, answering); }
                      else if (shownLines.length === 0 && found.some(item => asks.some(word => plainText(item.line).toLowerCase().includes(word)))) mentioned.add(holdingId);
                    }
                  }
                  perPolicyLines = composePerPolicyLines({ mentioned, beside, holdingTags: policyTags, own, unknown, printed, notListed: memberNotListed, linesByHolding: insurerLinesByHolding });
                }
              }
              if (perPolicyLines) {
                text = perPolicyLines.text; usedFacts = perPolicyLines.usedFacts; insurerLines = perPolicyLines.insurerLines; clauseHits = perPolicyLines.clauses;
                showInsurerDeterministic = insurerLines.length > 0; declinedAfterUnknown = false; limitUnknown = null;
              }
              // #844 T5b round 5: "Can I claim now?" also needs the wait the policy's own wording prints, which a schedule that only says "covered" does not show.
              const waitLines = [];
              if ((perHoldingVerdict || perPolicyLines) && NOW_ASK.test(declineMessage) && insurerWording && !wordingPending && !wordingUnavailable) {
                for (const topic of printedTopicsAsked(declineMessage)) for (const [holdingId, tag] of policyTags) {
                  if (memberNotListed.has(holdingId) || context.facts.some(fact => fact.holdingId === holdingId && fact.factKey.startsWith('waiting_') && primaryKeys.includes(fact.factKey))) continue;
                  const found = await insurerWording.linesFor({ householdId, holdingIds: [holdingId], question: `${PRINTED_TOPICS[topic].search} waiting period`, limit: PRINTED_LINES_READ, mode: 'ranked' });
                  const wait = found.find(item => Number.isInteger(item.page) && item.page > 0 && WAIT_LINE.test(item.line) && topicLineKind(topic, item) === 'quote');
                  if (wait) { waitLines.push(wait); text += `${waitLines.length === 1 ? `\n\n${INSURER_MULTI_HEADER}` : ''}\n${tag}: "${plainText(wait.line)}" (policy wording, page ${wait.page})\n${tag}: ${OTHER_LINES_SENTENCE}`; }
                }
                if (waitLines.length > 0) { text += `\n\n${INSURER_AND_OWN_SOURCE_LINE}`; insurerLines = [...(perPolicyLines ? insurerLines : []), ...waitLines]; showInsurerDeterministic = true; }
              }
              // I513-Q07-R2: when every co-payment line the answer saw is voluntary/opted/optional AND the household's own schedule facts show no co-payment,
              // code leads "No." with the printed voluntary clause as its C9 evidence, instead of Depends or not-found.
              let voluntaryCopayHit = null;
              if (clauseVerdictOn() && !verdictAsk && !codeVerdict && memoryAnswer === null && holdingLines.length === 0 && intent !== 'procedure_planning'
                && !caseQuestion && !memberPrefix && context.holdingIds.length <= 1 && !planKept && !claimLead && !overCap && !admissionFallback
                && isLimitAsk(asked) === 'copay') {
                const seenLines = [];
                const seenText = new Set();
                const copayPool = [...insurerCodeLines, ...insurerLines];
                if (copayPool.length === 0 && insurerWording && mayReadFacts && context.holdingIds.length > 0
                  && context.facts.some(f => f.sourceTier === 'own_pdf' && /^copay/i.test(f.factKey))
                  && await insurerWording.readyFor({ householdId, holdingIds: context.holdingIds })) {
                  const fetched = await insurerWording.linesFor({ householdId, holdingIds: context.holdingIds, question: retrievalAsked, rawQuestion: message, limit: 10, mode: 'ranked' });
                  copayPool.push(...fetched);
                }
                for (const item of copayPool) {
                  if (!item?.line || seenText.has(item.line)) continue;
                  seenText.add(item.line);
                  seenLines.push({ ...item, tier: 'ida_wording' });
                }
                voluntaryCopayHit = voluntaryCopayNo({ lines: seenLines, ownFacts: context.facts, conflictKeys });
                if (voluntaryCopayHit) {
                  limitUnknown = null;
                  if (answerSource !== 'model') {
                    insurerLines = [voluntaryCopayHit.lineObj];
                    showInsurerDeterministic = true;
                    declinedAfterUnknown = false;
                    usedFacts = [];
                  } else if (!insurerPassages.some(item => usedChunks.includes(item.id) && item.line?.line === voluntaryCopayHit.clause)) {
                    const matchedPassage = insurerPassages.find(item => item.line?.line === voluntaryCopayHit.clause);
                    if (matchedPassage) usedChunks = [...usedChunks, matchedPassage.id];
                  }
                }
              }
              // Q257 Q2-V: the PED wait question joins the limit shapes; only a per-plan wait list counts for it (see limit-depends.js).
              const limitTopic = isLimitAsk(asked, { ped: true });
              const limitCited = !voluntaryCopayHit && answerSource === 'model' && env.CHAT_LIMIT_DEPENDS_ENABLED === 'true' && !verdictAsk && !codeVerdict && !caseQuestion && !memberPrefix && holdingLines.length === 0
                && memoryAnswer === null && !LEADING_YES_NO.test(String(model?.text ?? '').trim()) && !/^(?:yes|no)\b/i.test(String(model?.text ?? '').trim().replace(/^no\s+(?=co-?\s?pay|room|limit|cap|deductible)/i, ''))
                && limitTopic !== null ? insurerPassages.filter(item => usedChunks.includes(item.id)).map(item => item.line?.line ?? '') : [];
              // G3 E02-q07: a model "Yes" on a co-payment the cited wording prints only from an entry age becomes Depends with the age named (limit-depends.js).
              const copayAge = !voluntaryCopayHit && !limitUnknown && answerSource === 'model' && env.CHAT_LIMIT_DEPENDS_ENABLED === 'true' && !verdictAsk && !codeVerdict && !caseQuestion && !memberPrefix
                && holdingLines.length === 0 && memoryAnswer === null && limitTopic === 'copay' && /^yes\b/i.test(String(model?.text ?? '').trim())
                ? copayEntryAge(insurerPassages.filter(item => usedChunks.includes(item.id)).map(item => item.line?.line ?? '')) : null;
              const limitDepends = voluntaryCopayHit ? null : (limitUnknown ?? copayAge ?? (limitCited.length > 0 ? limitDependsReason(limitCited, { topic: limitTopic }) : null));
              if (copayAge) {
                const rest = String(text).trim().replace(/^yes\b[\s,.:;!-]*/i, '');
                text = `${copayAge.reason}\n\n${rest.charAt(0).toUpperCase()}${rest.slice(1)}`;
              } else if (limitDepends && !limitUnknown) text = `${limitDepends.reason}\n\n${text}`;
              const shownOwnClauses = answerSource === 'deterministic' && (!showInsurerDeterministic || perPolicyLines) && !declinedAfterUnknown && !codeVerdict ? clauseHits : perHoldingVerdict?.clauses ?? [];

              const citedPassages = modelPassages.filter(item => usedChunks.includes(item.id) && item.scope !== 'ida_wording');
              // Insurer lines shown as sources: every line for the deterministic answer, only the cited ones for a model answer.
              const shownInsurer = answerSource === 'model' ? insurerPassages.filter(item => usedChunks.includes(item.id)).map(item => item.line) : showInsurerDeterministic ? (perPolicyLines || waitLines.length > 0 ? insurerLines : insurerLines.slice(0, 2)) : pointerLines;
              sources = await wordingSources({ householdId, passageList: answerSource === 'model' ? citedPassages : [], clauseList: shownOwnClauses, documents: context.documents, holdingIds: context.holdingIds });
              // Code owns the status: an answer that rests on no fact, chunk or computed check is "unknown".
              // The insurer's wording is its own kind of source (never kind "wording", which the beta reads as a page of the household's own documents).
              for (const item of shownInsurer) sources.push({ kind: 'insurer_wording', tier: 'insurer_wording', label: INSURER_UNCHECKED_LABEL, page: item.page, quote: quoteAround(item.line, insurerQuoteFocus(asked)).quote, ref: `insurer:${createHash('sha256').update(item.chunkId).digest('hex').slice(0, 32)}`, holding_id: item.holdingId ?? null });
              status = usedFacts.length > 0 || usedChunks.length > 0 || sources.length > 0 || (plan?.checks.length ?? 0) > 0 || (memoryAnswer !== null && (memoryAnswer.intent !== 'claim_route' || memoryAnswer.wording.length > 0)) ? 'evidence_found' : 'unknown';
              factIds = [...new Set(usedFacts.map(fact => fact.sourceIds[0]))];
              // Own-document readings the answer rests on, with their verbatim quote, document and page (status stays extracted_unverified).
              for (const fact of usedFacts) {
                const place = context.places.get(fact.sourceIds[0]);
                if (place?.documentId) sources.push({ kind: 'fact', fact_id: fact.sourceIds[0], fact_key: fact.factKey, status: fact.status, document_id: place.documentId, page: place.page, quote: spanQuoteFor(answerSource === 'model' ? model : null, householdId, fact)?.quote || place.quote, holding_id: fact.holdingId });
                else if (place?.quote && fact.sourceTier === 'ida_wording') sources.push({ kind: 'insurer_wording', tier: 'insurer_wording', label: isReviewedTermSourceId(fact.sourceIds[0]) ? INSURER_REVIEWED_LABEL : INSURER_UNCHECKED_LABEL, fact_id: fact.sourceIds[0], fact_key: fact.factKey, status: fact.status, page: place.page, quote: place.quote.slice(0, 160), holding_id: fact.holdingId ?? null });
              }

              // answer-card/v1 (#138): the card is built from the evidence above and released only through the guard, BEFORE anything is
              // stored or streamed. A dropped card replaces the text, status and sources everywhere (fail closed); check ids are logged.
              const pageOf = new Map(sources.filter(item => item.kind === 'wording').map(item => [`${item.document_id}|${item.ref}`, item.page]));
              const holdingOfWording = new Map(sources.filter(item => item.kind === 'wording').map(item => [`${item.document_id}|${item.ref}`, item.holding_id]));
              const wordingEvidence = answerSource === 'model'
                ? citedPassages.filter(item => item.sourceDocumentId).map(item => ({ documentId: item.sourceDocumentId, page: pageOf.get(`${item.sourceDocumentId}|${item.sourceRef}`) ?? null, ref: item.sourceRef, text: item.text, tier: item.scope, holdingId: holdingOfWording.get(`${item.sourceDocumentId}|${item.sourceRef}`) }))
                : shownOwnClauses.map(clause => { const ref = `clause:${createHash('sha256').update(clause.id).digest('hex').slice(0, 32)}`; return { documentId: clause.documentId, page: clause.page, ref, text: clause.window, tier: 'own_pdf', holdingId: holdingOfWording.get(`${clause.documentId}|${ref}`) }; });
              // The memory lines are the evidence of a memory answer: each line's text is what the card's source quotes (tier from the line's origin).
              // S6: a member line is computed from the member table or the owner's own declarations (a PED end date, "not listed"); it is never a printed
              // page, so it is tier user_declaration (no "As printed" chip) and its number check rests on the rule result, not on itself.
              // #503: a claim-route card is code arithmetic, so its lines are never a source (that would label computed text as wording); only the cited term quotes are.
              if (memoryAnswer?.intent === 'claim_route') {
                for (const item of memoryAnswer.wording) wordingEvidence.push({ ...item });
              } else if (memoryAnswer) {
                // Only a line that names its holding in its own id resolves; any other memory line carries no holdingId on the card (never guessed).
                const holdingOfMemoryLine = id => id.startsWith('holding:') ? id.slice('holding:'.length).split('.')[0] : id.startsWith('fact:') ? context.facts.find(fact => `fact:${fact.id}` === id || fact.sourceIds.some(sourceId => `fact:${sourceId}` === id))?.holdingId : undefined;
                for (const line of memoryAnswer.lines) {
                  const tier = memoryAnswer.intent === 'member' ? 'user_declaration' : MEMORY_SOURCE_TIERS[line.source] ?? 'ida_wording';
                  wordingEvidence.push({ documentId: 'household-memory', page: line.page ?? null, ref: line.id, text: line.text, tier, holdingId: holdingOfMemoryLine(line.id) });
                }
              }
              // Tier ida_wording (the card contract's insurer tier): an unknown tier would fall back to own_pdf and mislabel insurer text as the household's.
              for (const item of shownInsurer) wordingEvidence.push({ documentId: `insurer:${item.versionId}`, page: item.page, ref: `${item.chunkId}|${createHash('sha256').update(item.line).digest('hex').slice(0, 16)}`, text: item.line, tier: 'ida_wording', holdingId: item.holdingId, view: await insurerView(householdId, context.holdingIds, quoteAround(item.line, insurerQuoteFocus(asked)).quote, item.page) });
              for (const item of wordingEvidence) if (item.tier === 'own_pdf' && item.documentId !== 'household-memory') item.view = await ownView(householdId, item.documentId, item.page);
              // Computed checks (procedure planning) are code, not wording: their detail counts as evidence of the facts they read.
              const checkDetail = new Map();
              for (const check of plan?.checks ?? []) for (const id of check.factIds ?? []) checkDetail.set(id, [checkDetail.get(id), check.detail].filter(Boolean).join(' '));
              const evidenceFacts = [...usedFacts, ...context.facts.filter(fact => checkDetail.has(fact.sourceIds[0]) && !usedFacts.includes(fact))];
              const factEvidence = [];
              const asPrintedFactIds = new Set((codeVerdict?.ruleResult.inputs ?? []).filter(input => input.basis === 'as_printed').map(input => input.factId));
              const factEvidenceOf = async fact => {
                const place = context.places.get(fact.sourceIds[0]);
                const valueText = [formatFactValue(fact.entry.type, fact.value), checkDetail.get(fact.sourceIds[0])].filter(Boolean).join(' ');
                return { factId: fact.sourceIds[0], factKey: fact.factKey, status: fact.status, tier: fact.sourceTier, page: place?.page ?? null, quote: spanQuoteFor(answerSource === 'model' ? model : null, householdId, fact)?.quote || place?.quote || '', valueText, // A fact backing an as-printed code verdict carries the "not yet confirmed by you" chip (guard C9 needs it); every other source keeps today's label.
                notConfirmed: fact.checkWithInsurer === true && !asPrintedFactIds.has(fact.sourceIds[0]), holdingId: fact.holdingId, view: await ownView(householdId, place?.documentId, place?.page), ...(isReviewedTermSourceId(fact.sourceIds[0]) ? { label: INSURER_REVIEWED_LABEL } : {}) };
              };
              for (const fact of evidenceFacts) factEvidence.push(await factEvidenceOf(fact));
              // EXCL9 (owner order 2026-12-03): a coverage question answered from one printed wording clause gets a code-read Yes or No (clause-verdict.js). The verdict
              // reads only printed clause text the answer rests on: the passages the model cited, the insurer lines shown, the own clauses shown and the quotes of the facts
              // used. Model text never sets it; it can only make code show its own body instead of the model's (a contrary model claim is never shown under a code lead).
              // WHY these exclusions: a planner, decline, memory, case, member, fallback or multi-holding turn has its own answer or two contracts could differ, and an own
              // fact on the topic that fact-verdict.js left undecided (a maternity fact next to Excl18) must not be overridden by general wording.
              let clauseHit = null;
              if (clauseVerdictOn() && verdictAsk && !codeVerdict && !specLead && memoryAnswer === null && holdingLines.length === 0 && intent !== 'procedure_planning' && !caseQuestion && !memberPrefix
                && context.holdingIds.length <= 1 && !planKept && !claimLead && !overCap && !admissionFallback && !declinedAfterUnknown && status === 'evidence_found'
                && !context.facts.some(fact => primaryKeys.includes(fact.factKey) && !usedFacts.includes(fact))
                // REV404 F5: the person's own document reads the asked fact two ways; the insurer's general wording must not settle it.
                && !primaryKeys.some(key => conflictKeys.has(key))) {
                const clauseEvidence = [
                  ...(answerSource === 'model' ? modelPassages.filter(item => usedChunks.includes(item.id)).map(item => (item.scope === 'ida_wording'
                    ? { text: item.line.line, page: item.line.page, tier: 'ida_wording', addOn: item.line?.addOn === true, conditional: item.line?.conditional === true }
                    : { text: item.text, page: pageOf.get(`${item.sourceDocumentId}|${item.sourceRef}`) ?? null, tier: 'own_pdf' })) : []),
                  ...(answerSource !== 'model' && showInsurerDeterministic ? insurerLines.slice(0, 2).map(item => ({ text: item.line, page: item.page, tier: 'ida_wording', addOn: item.addOn === true, conditional: item.conditional === true })) : []),
                  ...shownOwnClauses.map(clause => ({ text: clause.window, page: clause.page, tier: 'own_pdf' })),
                  ...usedFacts.map(fact => { const place = context.places.get(fact.sourceIds[0]); return { text: place?.quote ?? '', page: place?.page ?? null, tier: fact.sourceTier, factId: fact.sourceIds[0], value: formatFactValue(fact.entry.type, fact.value) }; }),
                ];
                const clauseContext = [
                  // FIX-GR002: addOn = the insurer service marked the line as an add-on's text (clause-verdict.js reads it for buy-back codes only).
                  ...modelPassages.map(item => ({ text: item.scope === 'ida_wording' ? item.line.line : item.text, excluded: item.line?.excluded === true, addOn: item.line?.addOn === true })),
                  ...insurerLines.map(item => ({ text: item.line, excluded: item.excluded === true, addOn: item.addOn === true })),
                ];
                clauseHit = clauseVerdict({ question: asked, message, evidence: clauseEvidence, context: clauseContext, excl08Filler: env.CHAT_EXCL08_FILLER_ENABLED === 'true', topicCore: env.CHAT_TOPIC_CORE_ENABLED === 'true' });
              }
              // I513-Q04: a room-rent limit question answered from a printed "Actuals up to Sum Insured" line or reviewed room_rent_text fact gets a code "No." verdict.
              if (!clauseHit && clauseVerdictOn() && !verdictAsk && !codeVerdict && !specLead && !limitDepends && memoryAnswer === null && holdingLines.length === 0
                && intent !== 'procedure_planning' && !caseQuestion && !memberPrefix && context.holdingIds.length <= 1 && !planKept && !claimLead && !overCap && !admissionFallback
                && !declinedAfterUnknown && status === 'evidence_found' && limitTopic === 'room' && !primaryKeys.some(key => conflictKeys.has(key))) {
                const roomEvidence = [
                  ...(answerSource === 'model' ? modelPassages.filter(item => usedChunks.includes(item.id)).map(item => (item.scope === 'ida_wording'
                    ? { text: item.line.line, page: item.line.page, tier: 'ida_wording', addOn: item.line?.addOn === true, conditional: item.line?.conditional === true }
                    : { text: item.text, page: pageOf.get(`${item.sourceDocumentId}|${item.sourceRef}`) ?? null, tier: 'own_pdf' })) : []),
                  ...usedFacts.map(fact => { const place = context.places.get(fact.sourceIds[0]); return { text: place?.quote ?? '', page: place?.page ?? null, tier: fact.sourceTier, factId: fact.sourceIds[0], factKey: fact.factKey, value: formatFactValue(fact.entry.type, fact.value) }; }),
                ];
                const roomContext = [
                  ...modelPassages.map(item => ({ text: item.scope === 'ida_wording' ? item.line.line : item.text, excluded: item.line?.excluded === true, addOn: item.line?.addOn === true })),
                  ...insurerLines.map(item => ({ text: item.line, excluded: item.excluded === true, addOn: item.addOn === true })),
                ];
                clauseHit = roomRentNoLimit({ evidence: roomEvidence, context: roomContext });
              }
              // R28-1b: an unconditional printed cap on a room-rent or co-payment limit question gets a code "Yes.". WHY here: R28-1 removed the model's Yes lead,
              // and the Depends / No rules above and below have already had their turn; limitCapYes fails closed on any condition word or conflicting line.
              if (!clauseHit && env.CHAT_LIMIT_DEPENDS_ENABLED === 'true' && clauseVerdictOn() && !verdictAsk && !codeVerdict && !specLead && !limitDepends && memoryAnswer === null && holdingLines.length === 0
                && intent !== 'procedure_planning' && !caseQuestion && !memberPrefix && context.holdingIds.length <= 1 && !planKept && !claimLead && !overCap && !admissionFallback
                && !declinedAfterUnknown && status === 'evidence_found' && (limitTopic === 'room' || limitTopic === 'copay') && !voluntaryCopayHit && !primaryKeys.some(key => conflictKeys.has(key))) {
                const capEvidence = [
                  ...(answerSource === 'model' ? modelPassages.filter(item => usedChunks.includes(item.id)).map(item => (item.scope === 'ida_wording'
                    ? { text: item.line.line, page: item.line.page, tier: 'ida_wording', addOn: item.line?.addOn === true, conditional: item.line?.conditional === true, variantPage: item.line?.variantPage === true }
                    : { text: item.text, page: pageOf.get(`${item.sourceDocumentId}|${item.sourceRef}`) ?? null, tier: 'own_pdf' })) : []),
                  ...usedFacts.map(fact => { const place = context.places.get(fact.sourceIds[0]); return { text: place?.quote ?? '', page: place?.page ?? null, tier: fact.sourceTier, factId: fact.sourceIds[0], factKey: fact.factKey, value: formatFactValue(fact.entry.type, fact.value) }; }),
                ];
                const capContext = [
                  ...modelPassages.map(item => ({ text: item.scope === 'ida_wording' ? item.line.line : item.text, page: item.line?.page ?? item.page ?? null, excluded: item.line?.excluded === true, addOn: item.line?.addOn === true })),
                  ...insurerLines.map(item => ({ text: item.line, page: item.page ?? null, excluded: item.excluded === true, addOn: item.addOn === true })),
                ];
                clauseHit = limitCapYes({ topic: limitTopic, evidence: capEvidence, context: capContext });
              }
              if (!clauseHit && voluntaryCopayHit && !specLead && status === 'evidence_found') {
                clauseHit = voluntaryCopayHit;
              }
              // Seeded after the EXCL9 block above: that block has no `!clauseHit` guard and would overwrite an earlier hit with its own (null) result.
              if (!clauseHit && scheduleRowHit) clauseHit = scheduleRowHit;
              if (!clauseHit && keptAfterUnknown) clauseHit = keptAfterUnknown;
              // a8 PR-B C5: the basis kind of the printed-clause rule. The schedule-row reader returns no kind of its own; it is read here from the source.
              const clauseKind = clauseHit === null ? null : clauseHit === scheduleRowHit ? 'schedule_row' : clauseHit.kind ?? null;
              if (clauseHit) {
                // REV404 F3: on the model path the body is always code's: the reason, then the printed clause the verdict was read from. Model text never sits
                // under a code verdict (an obeyed injection in any wording cannot reach the card).
                if (answerSource === 'model') {
                  text = `${clauseHit.reason}\n\n${displayQuote(quoteAround(clauseHit.clause, insurerQuoteFocus(asked)))}${clauseHit.tier === 'ida_wording' ? `\n\n${INSURER_SOURCE_LINE}` : ''}`;
                } else if (showInsurerDeterministic) {
                  text = insurerPassageAnswer(insurerLines, { focus: insurerQuoteFocus(asked), question: asked, verdictLead: verdictAsk, reason: clauseHit.reason, tags: policyTags });
                } else text = `${clauseHit.reason}\n\n${text}`;
              }
              // T3.2: the relation label leads the headline of a normal-pipeline answer about one member; a stray placeholder never reaches the person.
              if (memberPrefix && memoryAnswer === null && holdingLines.length === 0) text = `${labelOfRelation(memberPrefix.relation)} (${memberPrefix.names[0]}):${perPolicyLines ? '\n' : ' '}${text}`;
              text = scrubMemberPlaceholders(text);
              // The lead and the claim line come from the final card verdict. A code verdict carries its own rule result; any other evidence-backed answer to a verdict question
              // is `depends` (a model answer or an insurer quote never backs a Yes or No). The model headline is not used then, so the headline is the first sentence of the body.
              // EXCL9: the clause rule names the printed clause, its page, tier and anchor; guard C9 lets it back Yes / No only when the card shows that clause.
              const clauseRule = clauseHit ? { ruleResultId: `clause_verdict:${createHash('sha256').update(clauseHit.clause).digest('hex').slice(0, 16)}`, verdict: clauseHit.verdict, ...(clauseHit.limit ? { limit: clauseHit.limit } : {}), values: [],
                inputs: [{ ...(clauseHit.factId ? { factId: clauseHit.factId } : {}), tier: clauseHit.tier, status: 'extracted_unverified', basis: 'printed_clause', page: clauseHit.page, anchor: clauseHit.anchor, clause: clauseHit.clause }] } : null;
              const verdictRules = codeVerdict ? [codeVerdict.ruleResult] : clauseRule ? [clauseRule]
                : specLead && !clauseRule ? [specLead.ruleResult]
                : (verdictAsk || limitDepends) && memoryAnswer === null && holdingLines.length === 0 ? [{ ruleResultId: 'answer_depends:turn', verdict: 'depends', values: [], inputs: [] }] : [];
              // A fixed decline reply (holdingLines) never gets the case line.
              const caseAnswer = caseQuestion && holdingLines.length === 0;
              // S2 relevance floor: a case answer whose cited lines name none of the question's treatment words (an ambulance clause for a dengue question) says nothing
              // about the case, so it becomes the fixed not-found text plus the claim line. A question that names only a topic passes when a cited fact has that topic key.
              const caseNamedWords = caseAnswer ? treatmentWordsIn(declineAsked).concat(treatmentWordsIn(declineMessage)) : [];
              // WHY generic words are set aside when a specific one is named: "hospitalisation" or "surgery" appears in almost every clause, so it would let an ambulance clause pass for dengue.
              const caseSpecificWords = caseNamedWords.filter(word => !/^(?:surgery|operation|procedure|admit(?:ted)?|admission|hospitali[sz](?:e|ed|ation)|room)$/.test(word));
              const caseWords = caseSpecificWords.length > 0 ? caseSpecificWords : caseNamedWords;
              // WHY the quoted span: the card shows only the span each source quotes, so a word elsewhere in the clause window is not what the person is shown.
              const caseQuotedSpans = [...wordingEvidence.map(item => (item.tier === 'own_pdf' ? quoteAround(item.text, insurerQuoteFocus(asked)).quote : quoteFrom(item.text))), ...factEvidence.map(item => quoteFrom(item.quote || item.valueText || ''))].join(' ').toLowerCase();
              // WHY the shown text too: the answer body can cut a clause before the treatment word ("It says: 'Excl08. Cosmetic ... excluded unless it is...'"), so a cancer
              // question would read "excluded" while the word sat only in the card quote.
              const caseShownText = String(text ?? '').toLowerCase();
              const caseIrrelevant = caseAnswer && !admissionFallback && !(answerSource === 'model' && shownInsurer.some(shown => admissionLines.some(item => item.line === shown.line))) && caseWords.length > 0 && !caseWords.flatMap(caseWordForms).some(word => caseQuotedSpans.includes(word) && caseShownText.includes(word)) && !factEvidence.some(item => factKeys.includes(item.factKey));
              // #844 F10: over two or more policies the floor still leaves every policy its own block. A line that names the asked benefit by another word ("maternity" for a
              // delivery question) is about the case; any other line falls, and each policy then reads as not read.
              const caseTopics = caseIrrelevant && perPolicyLines ? RULES_IN(askText(declineMessage)).filter(name => Object.hasOwn(PRINTED_TOPICS, name)) : [];
              const onCaseTopic = caseTopics.length > 0 && usedFacts.length === 0 && shownOwnClauses.length === 0 && shownInsurer.length > 0 && shownInsurer.every(item => caseTopics.some(topic => namesTopic(topic, item.line)));
              if (caseIrrelevant && !onCaseTopic) { text = perPolicyLines ? [...policyTags.values()].map(INSURER_NOT_READ_LINE).join('\n') : NOT_FOUND_TEXT; status = 'unknown'; sources = []; usedFacts = []; }
              const preClarifyText = text;
              let clarifications = null;
              let clarifyResult = null;
              // #694: the deterministic case checklist asks first. It reads only relation labels (never names), and a message that already states
              // the member or the urgency is not asked again. The model clarify task below is the fallback for turns the checklist does not cover.
              const checklistMembers = [...new Map(members.filter(member => member.relation !== 'other')
                .map(member => RELATION_LABELS[member.relation]).filter(Boolean).map(relationLabel => [relationLabel, { relationLabel }])).values()];
              const checklist = clarifyOn() && caseAnswer && classifyCaseKind(asked) !== 'other'
                ? buildClarifications({ message: asked, members: checklistMembers, known: { member: resolved.hits.length === 1 && !resolved.ambiguous } })
                : null;
              // #736: a plain PED question whose lines are all still inside their wait gets a code reason body with the covered-from date, never a not-found or a clarify ask.
              // A code or printed-clause No keeps its own body (the PED turn rule is then not used, as below).
              const pedLead = pedContext?.leadLines?.length > 0 && !digestAnswer && (codeVerdict?.ruleResult ?? clauseRule)?.verdict !== 'not_covered';
              const shouldClarify = !pedLead && !specLead && clarifyOn() && gateway?.enabled && membersLoaded && holdingLines.length === 0 && memoryAnswer === null
                && !digestAnswer && intent !== 'procedure_planning' && !codeVerdict && !factsAnswerAll && !claimLead
                && !(clauseHit && (clauseHit.verdict === 'covered' || clauseHit.verdict === 'not_covered'))
                && (modelSaidUnknown || caseIrrelevant || nothingRelevant || (caseAnswer && checklist !== null))
                && !rawMessage.includes('(Details:') && (state.deadlineAt - Date.now()) >= 4000;
              if (shouldClarify) {
                if (checklist !== null) {
                  clarifyResult = { clarifications: checklist, hintCount: 0, usage: null, source: 'checklist' };
                } else {
                  const modelClarify = await clarifyQuestion({
                    householdId, adultId: principal.adultId, message: asked, history: modelHistory, context,
                    passages: modelPassages, pedContext, members, startedAt, signal, deadlineAt: state.deadlineAt, membersLoaded,
                  });
                  clarifyResult = modelClarify ? { ...modelClarify, source: 'model' } : null;
                }
                if (clarifyResult) {
                  clarifications = clarifyResult.clarifications;
                  text = text.startsWith(NOT_FOUND_TEXT)
                    ? `${clarifications.intro}${text.slice(NOT_FOUND_TEXT.length)}`
                    : `${clarifications.intro}\n\n${text}`;
                  if (clarifyResult.usage) {
                    assistantMeta = {
                      ...assistantMeta,
                      tokensIn: (assistantMeta.tokensIn ?? 0) + clarifyResult.usage.tokensIn,
                      tokensOut: (assistantMeta.tokensOut ?? 0) + clarifyResult.usage.tokensOut,
                      costUsd: (assistantMeta.costUsd ?? 0) + clarifyResult.usage.costUsd,
                    };
                  }
                }
              }
              // S7: the PED block is appended after the relevance floor (its words must not fool it) and before the guard, which checks its dates through the rule results.
              // Per-line rule results go to the card as `unknown`; the one turn rule `depends` is put first so the card verdict can only fall to Depends, never rise.
              // A code `not_covered` keeps its own verdict. The turn rule also carries the code verdict's values and inputs so those numbers stay grounded.
              let pedTurn = null;
              if (pedContext && pedContext.lines.length > 0 && !digestAnswer) {
                const pedBlock = pedContext.lines.map(line => line.text).join('\n');
                if (pedLead) { text = `${pedContext.leadLines.join('\n')}\n\n${pedBlock}`; usedFacts = []; sources = []; } else text = `${text}\n\n${pedBlock}`;
                status = 'evidence_found';
                // REV404 F4: a printed-clause No stands like a fact No; a clause Yes still falls to Depends under the PED turn rule.
                pedTurn = pedContext.turnRule && (codeVerdict?.ruleResult ?? clauseRule)?.verdict !== 'not_covered'
                  ? { ...pedContext.turnRule, values: [...pedContext.turnRule.values, ...(codeVerdict?.ruleResult.values ?? [])], inputs: [...pedContext.turnRule.inputs, ...(codeVerdict?.ruleResult.inputs ?? [])] } : null;
                try { onEvent?.({ event: 'chat_ped_context', state: pedContext.kind, count: pedContext.conditionLines, outcome: pedLead ? 'not_covered' : pedTurn !== null ? 'depends' : 'unchanged' }); } catch { /* logging never breaks a turn */ }
              }
              const pedApplied = pedContext !== null && pedContext.lines.length > 0 && !digestAnswer;
              // The card of a PED lead rests on the PED block and the PED input facts only (guard C9 verifies a reviewed waiting_ped through them); the model's own wording and facts are not shown.
              const pedInputFactIds = new Set((pedTurn?.inputs ?? []).map(input => input.factId));
              const pedLeadFactRows = pedLead ? context.facts.filter(fact => pedInputFactIds.has(fact.sourceIds[0])) : [];
              const pedLeadFacts = await Promise.all(pedLeadFactRows.map(fact => factEvidenceOf(fact)));
              // The saved facts_used must match the facts the card shows (#743); a guard drop below resets it with the card.
              if (pedLead) usedFacts = pedLeadFactRows;
              // #844 T5b: per-holding verdict lines carry their own tagged leads; one untagged lead before them would read as a verdict for both policies.
              const originalVerdictLead = !perHoldingVerdict && (verdictAsk || Boolean(limitDepends) || Boolean(clauseRule) || Boolean(specLead));
              const guardTurn = { status, text, headline: pedLead || verdictAsk || limitDepends || clauseRule ? null : answerSource === 'model' && !memberPrefix && !citesInsurer ? (limitYesNoAsk && model?.headline ? stripLeadingYesNo(model.headline) : model?.headline) : null, verdictLead: !clarifications && originalVerdictLead, claimNote: (verdictAsk && isClaimShaped(asked)) || caseAnswer, caseQuestion: caseAnswer, wording: pedLead ? pedContext.evidence : [...(caseIrrelevant ? [] : wordingEvidence), ...(pedApplied ? pedContext.evidence : [])], facts: pedLead ? pedLeadFacts : caseIrrelevant ? [] : factEvidence, actions: memoryAnswer?.actions ?? [], codeRuleId: memoryAnswer?.codeRuleId ?? null, ruleResults: [...(pedTurn ? [pedTurn] : []), ...(memoryAnswer?.ruleResults ?? []), ...verdictRules, ...(pedApplied ? pedContext.lineRules : [])]
                .map(rule => (householdHoldsSeveral && (!PER_POLICY_FIRM_ANSWERS || askLeftover && rule !== perHoldingVerdict?.ruleResult) && FIRM_VERDICTS.has(rule.verdict) ? { ...rule, limit: undefined, verdict: 'depends' } : rule))
                .map(rule => gateFirmRule(rule, { askNegated, memberScopeLost, clauseRule, clauseKind, holdingCount: context.holdingIds.length })), conditions: [...(memoryAnswer?.conditions ?? []).map(condition => ({ ...condition, ref: memoryAnswer.lines.find(line => line.text.endsWith(` - ${condition.text}.`))?.id })), ...(pedApplied ? pedContext.conditions : [])], focus: insurerQuoteFocus(asked), choices: [...context.conflicts.filter(item => deterministicBase.shownConflictKeys.includes(item.factKey)).flatMap(item => item.choices), ...memoryChoices].slice(0, ANSWER_CARD_LIMITS.choices), ...(clarifications ? { clarifications } : {}) };
              // Every retry that can still show this turn's evidence keeps the same holding scope, so a retry never releases what the scope check dropped.
              const guardOptions = { contacts: memoryAnswer?.contacts ?? {}, holdingScope: narrowed && answerSource === 'model' ? context.holdingIds : null };
              guarded = guardTurnAnswer(guardTurn, guardOptions);
              if (!guarded.released && clarifications) {
                try { onEvent?.({ event: 'chat_clarify_failed', code: 'CLARIFY_GUARD_DROPPED', checks: guarded.failedChecks, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
                clarifications = null;
                text = pedApplied ? `${preClarifyText}\n\n${pedContext.lines.map(line => line.text).join('\n')}` : preClarifyText;
                guarded = guardTurnAnswer({ ...guardTurn, text, verdictLead: originalVerdictLead, clarifications: null }, guardOptions);
              }
              // #844 T5b: a tagged Yes or No stands only on a released card that is not downgraded and shows each fact behind it (same fact, page and policy);
              // otherwise every policy line is shown as Depends, so no line keeps a firm verdict the card does not back.
              if (perHoldingVerdict && guarded.released && text.includes(perHoldingVerdict.text) && perHoldingVerdict.text !== perHoldingVerdict.dependsText
                && (guarded.card.verdict !== perHoldingVerdict.ruleResult.verdict || !perHoldingVerdict.firmInputs.every(input => (guarded.card.sources ?? []).some(source => (source.factIds ?? []).includes(input.factId)
                  && source.page === input.page && source.holdingId === input.holdingId && typeof source.quote === 'string' && source.quote.length > 0)))) {
                text = text.replace(perHoldingVerdict.text, () => perHoldingVerdict.dependsText);
                guarded = guardTurnAnswer({ ...guardTurn, text, ruleResults: guardTurn.ruleResults.map(rule => (rule === perHoldingVerdict.ruleResult ? { ...rule, verdict: 'depends' } : rule)) }, guardOptions);
              }
              if (clarifications && guarded.released) {
                try { onEvent?.({ event: 'chat_clarify_asked', questions: clarifications.questions.length, hints: clarifyResult?.hintCount ?? 0, source: clarifyResult?.source ?? 'model', latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
              }
              // DG27: a nominee pointer whose cited clause the guard refuses keeps today's pointer (no page, no source), never the documents-don't-say card.
              if (!guarded.released && pointerLines.length > 0) {
                text = NOMINEE_ANSWER; status = 'unknown'; sources = [];
                guarded = guardTurnAnswer({ ...guardTurn, status, text, wording: [] }, guardOptions);
              }
              // dep-contact: a released Depends answer to the owner's yes/no question may also show the insurer's phone and e-mail (and an e-mail draft).
              // The answer text, status and sources never change; with no contact the first card stands.
              // With CHAT_DEPENDS_REASON_ENABLED every released Depends answer, not only a yes/no ask, also gets the reason line.
              let reasonAdded = false;
              const dependsReleased = !clarifications && guarded.released && DEPENDS_CARD_VERDICTS.includes(guarded.card.verdict);
              if (dependsReleased && (dependsReasonOn() || (dependsContactOn() && mayReadFacts && verdictAsk))) {
                // A model answer, a member answer or a code rule already gives its own reason; only bare printed lines, or none, need the "why" sentence.
                const ownReason = answerSource === 'model' || memoryAnswer !== null || Boolean(codeVerdict) || Boolean(clauseRule) || Boolean(specLead) || pedLead || Boolean(limitDepends);
                const reasonBasis = !dependsReasonOn() ? null : ownReason ? 'rule' : (guarded.card.sources ?? []).length > 0 ? 'wording' : 'none';
                // A dropped clarify step released a newer text than guardTurn holds, so the reason line is added to the released one.
                const releasedTurn = reasonBasis === null ? guardTurn : { ...guardTurn, text, verdictLead: originalVerdictLead, clarifications: null };
                const withContact = await dependsContactCard({ householdId, turnInput: releasedTurn, contacts: memoryAnswer?.contacts ?? {}, card: guarded.card, holdingIds: context.holdingIds, question: storedMessage,
                  lookup: dependsContactOn() && mayReadFacts, reasonBasis });
                if (withContact) { reasonAdded = reasonBasis !== null && withContact.card.answer !== guarded.card.answer; guarded = withContact; }
              }
              // #844 T5b round 4: a turn narrowed to one of several policies names that policy on every Yes or No line, so the answer is never read as all policies'.
              // WHY after the guard: the lead is added from the final card verdict there. With no name to give, the verdict falls to Depends. A model answer
              // whose card holds no code verdict is left as it is.
              let namedLines = false;
              if (narrowed && guarded.released && (answerSource === 'deterministic' || FIRM_VERDICTS.has(guarded.card.verdict))) {
                const tag = (await planTagsOfTurn({ householdId, context: gathered })).get(context.holdingIds[0]);
                if (!tag && FIRM_VERDICTS.has(guarded.card.verdict)) guarded = guardTurnAnswer({ ...guardTurn, text, clarifications: null, ruleResults: guardTurn.ruleResults.map(rule => (FIRM_VERDICTS.has(rule.verdict) ? { ...rule, verdict: 'depends' } : rule)) }, guardOptions);
                else if (tag) {
                  const answer = nameFirmLines(guarded.card.answer, tag);
                  namedLines = answer !== guarded.card.answer;
                  if (namedLines) guarded = { ...guarded, card: { ...guarded.card, answer } };
                }
              }
              // The Depends lead speaks for the household, so it stands on a line of its own and every policy line opens with its policy's name.
              const leadHere = `${ANSWER_CARD_VERDICT_LEADS.depends} `;
              if (perPolicyLines && guarded.released && guarded.card.answer.startsWith(leadHere)) {
                guarded = { ...guarded, card: { ...guarded.card, answer: `${leadHere.trim()}\n${guarded.card.answer.slice(leadHere.length)}` } };
                namedLines = true;
              }
              // One text everywhere: the streamed, stored and card answer are the guarded card answer (it carries the lead, after any C9 downgrade).
              if ((verdictAsk || caseAnswer || limitDepends || clauseRule || specLead || reasonAdded || namedLines) && guarded.released) text = guarded.card.answer;
              if (!guarded.released) {
                text = guarded.card.answer; status = 'unknown'; sources = []; usedFacts = [];
                try { onEvent?.({ event: 'chat_answer_dropped', checks: guarded.failedChecks }); } catch { /* logging never breaks a turn */ }
              }
              // #701: the provider was down and the turn would show the not-found text. That text is false (the model never read the documents),
              // so code shows the honest retry text. A turn whose model call did not fail (a real not-found), a code memory answer and a code checklist ask are unchanged.
              // B3 (model_unknown sub-branch): the model read the lines and said unknown and the turn ends on the generic not-found text, but code holds
              // floor-passing printed lines: code writes a Depends with why and what settles it, above those lines. One holding only; never model text.
              if (bundleOn() && modelSaidUnknown && status === 'unknown' && declineKind === null && memoryAnswer === null && holdingLines.length === 0 && clarifyResult?.source !== 'checklist'
                && intent !== 'procedure_planning' && !caseQuestion && context.holdingIds.length === 1 && bundleFloor.length > 0 && guarded.released) {
                // Topic-equality rule: a floor pass alone is not enough; a line is shown only when its code topic equals the question's.
                const bLines = bundleFloor.filter(item => sameCodeTopic(item.line, asked)).slice(0, 2);
                if (bLines.length > 0) {
                  const bText = insurerPassageAnswer(bLines, { focus: insurerQuoteFocus(asked), question: asked, verdictLead: verdictAsk, reason: verdictAsk ? BUNDLE_UNKNOWN_REASON_VERDICT : BUNDLE_UNKNOWN_REASON, tags: policyTags });
                  const bSources = bLines.map(item => ({ kind: 'insurer_wording', tier: 'insurer_wording', label: INSURER_UNCHECKED_LABEL, page: item.page, quote: quoteAround(item.line, insurerQuoteFocus(asked)).quote, ref: `insurer:${createHash('sha256').update(item.chunkId).digest('hex').slice(0, 32)}`, holding_id: item.holdingId ?? null }));
                  const bWording = [];
                  for (const item of bLines) bWording.push({ documentId: `insurer:${item.versionId}`, page: item.page, ref: `${item.chunkId}|${createHash('sha256').update(item.line).digest('hex').slice(0, 16)}`, text: item.line, tier: 'ida_wording', holdingId: item.holdingId, view: await insurerView(householdId, context.holdingIds, quoteAround(item.line, insurerQuoteFocus(asked)).quote, item.page) });
                  const bGuarded = guardTurnAnswer({ ...guardTurn, status: 'evidence_found', text: bText, headline: null, claimNote: false, caseQuestion: false, wording: bWording, facts: [], clarifications: null }, { contacts: {} });
                  if (bGuarded.released) { guarded = bGuarded; text = bGuarded.card.answer; status = 'evidence_found'; sources = bSources; usedFacts = []; factIds = []; clarifications = null; }
                }
              }
              const providerDownClass = model?.failed === 'provider_failure' ? model.errorClass : undefined;
              if (status === 'unknown' && declineKind === null && memoryAnswer === null && clarifyResult?.source !== 'checklist' && PROVIDER_DOWN_CLASSES.includes(providerDownClass)) {
                clarifications = null; sources = []; usedFacts = []; factIds = [];
                guarded = guardTurnAnswer({ ...guardTurn, status, text: PROVIDER_UNAVAILABLE_TEXT, headline: null, verdictLead: false, claimNote: false, caseQuestion: false, wording: [], facts: [], actions: [], codeRuleId: null, ruleResults: [], conditions: [], choices: [], clarifications: null }, { contacts: {} });
                text = guarded.card.answer;
                assistantMeta = { ...assistantMeta, modelStatus: 'provider_failure', modelErrorClass: providerDownClass };
                try { onEvent?.({ event: 'chat_provider_unavailable', code: providerDownClass, latencyMs: Date.now() - startedAt }); } catch { /* logging never breaks a turn */ }
              }
            }
            // A model call failed this turn (the fallback's, else the failed digest call's): its closed class rides on meta (digest on) and the answer event.
            const modelErrorClass = digestAnswer ? undefined : assistantMeta.modelErrorClass ?? digestErrorClass;
            if (digestOn) emit('meta', { ...metaBase, retrieval_mode: digestAnswer ? 'digest' : mode, ...metaCounts, fallback_reason: fallbackReason, model_calls: digestCalls + (digestAnswer ? 0 : modelCalls(model)), ...(modelErrorClass ? { model_error_class: modelErrorClass } : {}) });
            // A digest call that ran but was refused (fallback used) was still paid for: its tokens and cost join the stored turn.
            const spent = digestAnswer ? null : digestSpent;
            // A turn past its deadline (or whose client was told it timed out) is never stored: no partial answer, a retry is a clean turn.
            if (signal.aborted) throw coded('CHAT_TURN_TIMEOUT', 'The turn took too long.', 504);
            text = scrubMemberPlaceholders(text);
            if (privacyLine !== null) text = `${privacyLine}\n\n${text}`;
            // R3 S7: the stored question and answer hold the person's own words and a member's name; member erasure finds a turn by its `member:<id>` trace id,
            // so every member the question named or the answer was about is listed, whichever path answered.
            // R3c NF5: a relation word that no single member answered to ("saas" with two in-laws) lists every member with that relation, so erasing any of them
            // removes the turn.
            const candidateIds = resolved.hits.filter(hit => hit.memberId === null).flatMap(hit => members.filter(member => member.relation === hit.relation).map(member => member.id));
            // S7: the PED block can name a member the question did not (a no-member disease question), so its members join the erasure ids and its own trace is merged below.
            const pedTraced = pedContext !== null && pedContext.lines.length > 0 && !digestAnswer;
            const memberTraceIds = [...new Set([...resolved.hits.map(hit => hit.memberId), memberPrefix?.id, ...candidateIds, ...(pedTraced ? pedContext.trace.memberIds : [])].filter(id => typeof id === 'string'))].map(id => `member:${id}`);
            // S5a: how the turn ended, stored with it (migration 080). A digest answer ran no fallback model, so its model result is ignored.
            const outcome = turnOutcome({ declineKind, guardReleased: guarded?.released !== false, model: digestAnswer ? null : model, modelStatus: assistantMeta.modelStatus, status });
            const cardVerdict = ANSWER_CARD_VERDICTS.includes(guarded?.card?.verdict) ? guarded.card.verdict : 'unknown';
            state.committing = true;
            const stored = await chatRepository.appendExchange({
              householdId, threadId,
              user: { text: storedMessage, inputKind, audioDocumentId },
              assistant: {
                text, intent, answerSource, provider: assistantMeta.provider ?? null, model: assistantMeta.model ?? null, redactedPromptHash: assistantMeta.redactedPromptHash ?? null,
                tokensIn: (assistantMeta.tokensIn ?? 0) + (spent?.tokensIn ?? 0), tokensOut: (assistantMeta.tokensOut ?? 0) + (spent?.tokensOut ?? 0),
                costPaise: (assistantMeta.costUsd ?? 0) + (spent?.costUsd ?? 0) ? Math.ceil(((assistantMeta.costUsd ?? 0) + (spent?.costUsd ?? 0)) * (Number(env.COST_PAISE_PER_USD) > 0 ? Number(env.COST_PAISE_PER_USD) : 9000)) : 0,
                latencyMs: Date.now() - startedAt,
                verdict: cardVerdict, fallbackKind: outcome.kind, fallbackDetail: outcome.detail,
                // #578: the card's limit class, logged beside the verdict. Only when it pairs with the stored verdict (the card builder and guard C4 already enforce it),
                // so this logging column can never make the insert fail.
                limitClass: ANSWER_CARD_LIMIT_VERDICT[guarded?.card?.limit] === cardVerdict ? guarded.card.limit : null,
              },
              consent: answerSource === 'model' ? { grantId: model.grantId, adultId: principal.adultId, provider: assistantMeta.provider } : null,
              trace: { mode, holdingIds: memoryAnswer || pedTraced ? [...new Set([...context.holdingIds, ...(memoryAnswer?.trace.holdingIds ?? []), ...(pedTraced ? pedContext.trace.holdingIds : [])])] : context.holdingIds, factIds: memoryAnswer || pedTraced ? [...new Set([...factIds, ...(memoryAnswer?.trace.factIds ?? []), ...(pedTraced ? pedContext.trace.factIds : [])])] : factIds, chunkIds: [...new Set([...passages.map(item => item.id), ...(model && !digestAnswer ? insurerPassages.map(item => item.id) : []), ...digestSent, ...(memoryAnswer?.trace.chunkIds ?? []), ...(pedTraced ? pedContext.trace.chunkIds : []), ...memberTraceIds, ...(['member', 'claim_route'].includes(memoryAnswer?.intent) ? [MEMBER_TABLE_TRACE_ID] : [])])], conflictIds: context.conflicts.map(item => item.id) },
            });

            // S5c: the once-per-adult NPS prompt. Only an owner's answered turn counts (not a decline, a not-found or a failed model turn), and only with the
            // flag on, so a flag-off or non-owner turn runs no NPS query. The prompt needs analytics consent because its answer can only be sent through the
            // consent-gated outbox. Any failure here leaves nps_due false: the turn is already stored and never fails on this step.
            let npsDue = false;
            if (feedbackOn() && outcome.kind === 'none' && status === 'evidence_found' && mayReadFacts) {
              try {
                const mayShow = Boolean(analytics?.enabled()) && await analytics.repository.hasConsent(householdId);
                npsDue = (await chatRepository.noteAnsweredTurn({ householdId, adultId: principal.adultId, mayShow, at: clock().toISOString() })).due;
              } catch (error) {
                npsDue = false;
                try { onEvent?.({ event: 'chat_nps_check_failed', code: typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.code) ? error.code : 'CHAT_NPS_CHECK_FAILED' }); } catch { /* logging never breaks a turn */ }
              }
            }

            for (let at = 0; at < text.length; at += DELTA_CHARS) emit('delta', { text: text.slice(at, at + DELTA_CHARS) });
            emit('answer', {
              turn_id: stored.assistantTurnId, status, intent, answer: text, answer_source: answerSource,
              ...(assistantMeta.modelStatus ? { model_status: assistantMeta.modelStatus } : {}),
              ...(modelErrorClass ? { model_error_class: modelErrorClass } : {}),
              facts_used: usedFacts.map(factView),
              sources,
              card: privacyLine !== null && typeof guarded.card?.answer === 'string' ? { ...guarded.card, answer: `${privacyLine}\n\n${guarded.card.answer}` } : guarded.card,
              computed: plan ? { version: plan.version, checks: plan.checks.map(check => ({ id: check.id, status: check.status, detail: check.detail, fact_ids: check.factIds })), summary: plan.summary, missing_inputs: plan.missingInputs } : null,
              open_conflicts: context.conflicts.filter(item => byKey.has(item.factKey)).map(item => ({ conflict_id: item.id, fact_key: item.factKey, holding_id: item.holdingId })),
              audio_retained: audioDocumentId !== null, created_at: clock().toISOString(),
              elapsed_ms: Math.max(0, Math.trunc(clock().getTime() - state.turnStartedMs)),
              ...(feedbackOn() ? { nps_due: npsDue } : {}),
            });
            emit('done', {});
            // Shadow hook (TPR S3 W7): runs after the commit and the last stream event; swallows every failure and never changes the turn.
            await finishRecordShadow(recordShadow, { onEvent, clock, memoryFacts, holdingMemberRepository, recordInputs, householdId, adultId: principal.adultId, mayReadFacts, holdingIds: context.holdingIds, served: { verdict: cardVerdict, source: answerSource, fallback: outcome.kind } });
            await finishCardShadow(cardShadow, { onEvent, clock, cardInputs, householdId, adultId: principal.adultId, mayReadFacts, holdingIds: context.holdingIds });
            // Counts for product analytics. The route reads this; it is never sent to the client.
            return Object.freeze({
              householdId, intent: CHAT_INTENTS.includes(intent) ? intent : 'unknown', provider: ANALYTICS_PROVIDERS.includes(assistantMeta.provider) ? assistantMeta.provider : 'none',
              tokens: (assistantMeta.tokensIn ?? 0) + (assistantMeta.tokensOut ?? 0) + (spent?.tokensIn ?? 0) + (spent?.tokensOut ?? 0), ms: Date.now() - startedAt, factsUsed: usedFacts.length,
              verdict: cardVerdict, fallback: outcome.kind, source: answerSource, feedback: feedbackOn(),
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
