// Chat answer from the evidence bundle (EB-B4, issue #849).
//
// Why it exists: the model may choose which held facts answer a question and in what order, and nothing else. This module offers the facts of the
// turn by alias, sends one gated call, checks the pick and lets code write every word.
//
// Invariant: it never throws and never returns a partial answer. Any doubt returns null and the caller serves the answer it has today.
import { createHash } from 'node:crypto';
import { CHAT_ANSWER_BUNDLE_MAX_ITEMS, CHAT_ANSWER_BUNDLE_TASK } from '../../features/ai-analysis/gateway-contract.js';
import { createChatTokenScope, gateText, gateTextForHousehold, sealModelInput } from '../../features/ai-analysis/privacy-evidence-gate.js';
import { bundleAskOf, buildEvidenceBundle } from '../../features/evidence-bundle/index.js';
import { expandAsk, hasUnknownWord, itemRefusal, namesPerson, qualifierKeys, topicOfItem, topicOfKey, validateBundlePick, yesNoShape } from '../../features/evidence-bundle/answer-pick.js';
import { BUNDLE_TEXT_MAX, renderBundleAnswer, renderBundleItem } from '../../features/evidence-bundle/answer-render.js';
import { formatFactValue } from '../../features/insurance-rules/fact-format.js';
import { extractNumbers, isGrounded } from '../../features/chat-answer-guard/number-normaliser.js';
import { ANSWER_CARD_LIMITS } from '../../contracts/answer-card.js';
import { splitAnswerText } from './chat-answer-card.js';

// Not measured yet: everything from the first await to the last gets 4 s together.
export const BUNDLE_ANSWER_BUDGET_MS = 4000;
export const bundleAnswerEnabled = env => env?.CHAT_ANSWER_BUNDLE_ENABLED === 'true';

const GATE_CODES = new Set(['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED']);
const allItems = bundle => Object.values(bundle.slots).flatMap(slot => slot.items);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const refuse = code => { throw Object.assign(new Error(code), { refusal: code }); };

const holdingsOf = context => context.holdingIds.map(holdingId => ({
  holdingId,
  hasDocument: context.documents.some(document => document.holdingId === holdingId && document.own === true),
  facts: context.facts.filter(fact => fact.holdingId === holdingId),
  places: context.places,
  product: null,
}));

// The card shows sources from the turn's facts, so an item is usable only when exactly one fact of its policy stands behind it.
const factOf = (item, facts) => {
  const matches = facts.filter(fact => fact.holdingId === item.holdingId && fact.factKey === item.key && (fact.scopeKey ?? '') === item.scopeKey);
  return matches.length === 1 ? matches[0] : null;
};

// The answer guard (C3) drops a whole answer with a number its source does not hold, and by then today's answer can no longer run. So each line is
// checked first, against the evidence chat-answer-card.js gives that same fact: its quote, plus the formatted value unless it is an unchecked insurer fact.
const evidenceNumbers = (fact, places) => {
  const quote = places.get(fact.sourceIds[0])?.quote || '';
  const quoteOnly = fact.sourceTier === 'ida_wording' && fact.status === 'extracted_unverified';
  return extractNumbers(quoteOnly ? quote : [quote, formatFactValue(fact.entry.type, fact.value)].filter(Boolean).join(' '));
};
const numbersBacked = (text, pool) => extractNumbers(text).every(number => isGrounded(number, pool));
// The guard reads the card's headline and explanation, and their length cut can split a number ("Rs 2 lakh" becomes "Rs 2").
const cardBacked = (text, pool) => { const { headline, explanation } = splitAnswerText(text); return numbersBacked(headline, pool) && numbersBacked(explanation, pool); };

// null is "this turn has none"; undefined means the caller forgot to pass it, and a guard never runs on a guess.
const QUESTION_TEXTS = Object.freeze({ raw: false, asked: false, canonical: true, decline: false });
const readTexts = texts => {
  const ok = texts !== null && typeof texts === 'object' && Array.isArray(texts.earlier) && texts.earlier.every(text => typeof text === 'string')
    && Object.entries(QUESTION_TEXTS).every(([key, mayBeNull]) => (typeof texts[key] === 'string' && texts[key].trim() !== '') || (mayBeNull && texts[key] === null));
  return ok ? { now: Object.keys(QUESTION_TEXTS).map(key => texts[key]).filter(text => text !== null), earlier: texts.earlier } : null;
};
const isMs = value => Number.isFinite(value) && value > 0;
const stringList = value => Array.isArray(value) && value.every(entry => typeof entry === 'string');

const isReady = ({ gateway, context, membersLoaded, memberNamed, yesNoAsk, beyondFacts, passageCount, askedKeys, namedKeys, droppedKeys, holdingTags, deadlineAt, reserves }) => gateway?.enabled === true && typeof gateway.callRouted === 'function'
  && membersLoaded === true && context?.mayReadFacts === true && [memberNamed, yesNoAsk, beyondFacts].every(value => typeof value === 'boolean') && Number.isInteger(passageCount)
  && [askedKeys, namedKeys, droppedKeys].every(stringList) && holdingTags instanceof Map && Number.isFinite(deadlineAt) && isMs(reserves?.answerCallMs) && isMs(reserves?.codeMs);

const metaOf = (metadata, startedAt) => ({ provider: metadata.provider, model: metadata.model, tokensIn: metadata.inputTokens, tokensOut: metadata.outputTokens, costUsd: metadata.costUsd, latencyMs: Date.now() - startedAt });

// One timer over every await. A person who leaves and a spent budget both reject the race, and the provider call gets the same signal.
function openBudget(signal) {
  const controller = new AbortController();
  let reject;
  const over = new Promise((_, fail) => { reject = fail; });
  over.catch(() => {}); // it may reject while nothing is racing it
  const stop = refusal => { reject(Object.assign(new Error(refusal), { refusal })); controller.abort(); };
  const onAbort = () => stop('aborted');
  const timer = setTimeout(() => stop('timeout'), BUNDLE_ANSWER_BUDGET_MS);
  signal?.addEventListener('abort', onAbort, { once: true });
  return { signal: controller.signal, within: promise => Promise.race([promise, over]), close: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); } };
}

async function answer(args, note) {
  if (args.signal?.aborted) refuse('aborted');
  const { gateway, authorize, loadKnownIdentifiers, householdId, questionTexts, context, intent, askedKeys, namedKeys, droppedKeys, holdingTags: tags, passageCount, yesNoAsk, beyondFacts, memberNamed, startedAt, deadlineAt, reserves, signal } = args;
  const texts = readTexts(questionTexts);
  if (texts === null || !isReady(args)) refuse('not_ready');
  // The person's own words are read too: a rewritten question can lose "my mother" or "can I". No bundle item names a person yet.
  // Every earlier user turn counts too, because "and the co-payment?" may still be about the person named before it.
  if (memberNamed || [...texts.now, ...texts.earlier].some(namesPerson)) refuse('member_named');
  if (intent === 'procedure_planning' || yesNoAsk || beyondFacts || passageCount > 0 || texts.now.some(yesNoShape)) refuse('not_eligible');
  if (texts.now.some(text => hasUnknownWord(text, [...tags.values()]))) refuse('unknown_word');
  if (askedKeys.length === 0 || context.holdingIds.length === 0) refuse('no_topic');
  const allAsked = [...new Set([...askedKeys, ...namedKeys])];
  const asked = expandAsk(allAsked);
  // A household-wide fact belongs to no single policy, and the builders read facts by policy.
  if (context.facts.some(fact => asked.factKeys.includes(fact.factKey) && (fact.holdingId == null || fact.memberId != null))) refuse('unscoped_fact');
  if (asked.factKeys.some(key => droppedKeys.includes(key) || context.conflicts.some(conflict => conflict.factKey === key))) refuse('conflict');

  const bundle = buildEvidenceBundle({ ask: bundleAskOf({ intent, ...asked }), holdings: holdingsOf(context) });
  const ask = { holdingIds: context.holdingIds, memberNamed: false, memberIds: [], askedKeys: allAsked, namedKeys };
  const topics = new Set(allAsked.map(topicOfKey));
  const qualifiers = qualifierKeys(topics);
  const onTopic = allItems(bundle).filter(item => topics.has(topicOfItem(item)));
  if (onTopic.length === 0) refuse('no_items');
  // Saying nothing about one asked topic would read as "no limit".
  const heldTopics = new Set(onTopic.map(topicOfItem));
  if ([...topics].some(id => !heldTopics.has(id))) refuse('topic_gap');
  const candidates = [...onTopic, ...allItems(bundle).filter(item => !onTopic.includes(item) && item.holdingId !== null && qualifiers.has(item.key))];
  // Every candidate answers or qualifies the question, so one that cannot show is a limit the answer would hide.
  if (candidates.length > CHAT_ANSWER_BUNDLE_MAX_ITEMS || !candidates.every(item => itemRefusal(item, ask) === null && factOf(item, context.facts) !== null && renderBundleItem(item, { all: candidates, tags }) !== null)) refuse('unrenderable');
  const offered = new Map(candidates.map((item, index) => [`i${index + 1}`, item.id]));
  // The longest answer any pick can become is built first, so a call that could never show is never paid for.
  const longest = validateBundlePick({ bundle, offered, pick: { status: 'extracted_unverified', lines: [...offered.keys()].map(alias => ({ item: alias, connective: null })) }, ask });
  if (!longest.ok) refuse(longest.code);
  if (renderBundleAnswer({ bundle, lines: longest.lines, tags, holdingIds: context.holdingIds }) === null) refuse('unrenderable');
  // A fact past the card's source limit has no evidence there, so its numbers would be dropped too.
  const lineOf = item => `${context.holdingIds.length > 1 ? `${tags.get(item.holdingId)}: ` : ''}${renderBundleItem(item, { all: candidates, tags })}`;
  if (candidates.length > ANSWER_CARD_LIMITS.sources || !candidates.every(item => {
    const pool = evidenceNumbers(factOf(item, context.facts), context.places);
    return numbersBacked(lineOf(item), pool) && cardBacked(lineOf(item), pool);
  })) refuse('unrenderable');
  // A refused bundle call must leave room for today's answer call and the code that follows it.
  if (deadlineAt - Date.now() < BUNDLE_ANSWER_BUDGET_MS + reserves.answerCallMs + reserves.codeMs) refuse('no_time');

  const budget = openBudget(signal);
  try {
    let memo;
    const loader = () => (memo ??= loadKnownIdentifiers(householdId));
    const tokenScope = createChatTokenScope();
    const gate = async text => (await budget.within(gateTextForHousehold(text, { householdId, loadKnownIdentifiers: loader, tokenScope }))).gated;
    const gatedQuestion = await gate(questionTexts.asked);
    const items = [];
    for (const [index, item] of candidates.entries()) {
      const fact = factOf(item, context.facts);
      // A text value is document text: the model gets a fixed phrase in its place, so nothing printed can speak to it.
      const value = item.value.kind === 'text' ? gateText('printed on the schedule', { knownIdentifiers: [] }) : await gate(formatFactValue(fact.entry.type, fact.value));
      items.push({ item_id: `i${index + 1}`, key: item.key, policy: String.fromCharCode(65 + context.holdingIds.indexOf(item.holdingId)), value });
    }
    const input = sealModelInput(CHAT_ANSWER_BUNDLE_TASK, { payload: { question: gatedQuestion, items } });
    const redactedPromptHash = sha256(JSON.stringify({ q: gatedQuestion.text, i: items.map(item => [item.item_id, item.key, item.policy, item.value.text]) }));

    note.called = true;
    const call = gateway.callRouted({ task: CHAT_ANSWER_BUNDLE_TASK, input, householdId, signal: budget.signal, authorize });
    // Read from the call itself, not from the race: a provider that answers after the budget still charged for it.
    Promise.resolve(call).then(value => note.paid(value?.metadata), error => note.paid(error?.failedUsage)).catch(() => {});
    const result = await budget.within(call);
    const { metadata } = result;
    if (metadata.calls === 0) refuse('unavailable');

    const checked = validateBundlePick({ bundle, offered, pick: result.output, ask });
    if (!checked.ok) refuse(checked.code);
    const rendered = renderBundleAnswer({ bundle, lines: checked.lines, tags, holdingIds: context.holdingIds });
    if (rendered === null || rendered.text.length > BUNDLE_TEXT_MAX) refuse('unrenderable');
    const byId = new Map(candidates.map(item => [item.id, item]));
    const usedFacts = rendered.itemIds.map(id => (byId.has(id) ? factOf(byId.get(id), context.facts) : null));
    if (usedFacts.includes(null)) refuse('unmapped');
    // The order and joining words the model picked can move the cut, so the exact text is checked once more.
    if (!cardBacked(rendered.text, usedFacts.flatMap(fact => evidenceNumbers(fact, context.places)))) refuse('unrenderable');

    // Consent may have been withdrawn while the model ran: the same grant must still hold for the provider that answered.
    const grantId = result.authorization?.grantId ?? null;
    const current = grantId === null ? null : await budget.within(authorize(metadata.provider));
    if (current === null || current?.grantId !== grantId) refuse('consent_changed');
    if (signal?.aborted) refuse('aborted');
    note.count = checked.lines.length;
    return {
      text: rendered.text, headline: null, usedFacts: [...new Set(usedFacts)], usedChunks: [], evidenceQuotes: new Map(), redactedPromptHash, grantId, calls: metadata.calls ?? 1, meta: metaOf(metadata, startedAt),
    };
  } finally { budget.close(); }
}

/**
 * The answer in the shape modelAnswer returns, or null when today's path should answer.
 * onSpent(meta) gets the usage of a paid call that did not become the answer, once, and also when the provider replies after the budget ended.
 */
export async function answerFromBundle(args) {
  let onEvent = null;
  let served = null; let usage = null; let settled = false; let told = false;
  const tell = () => {
    if (!settled || served !== null || usage === null || told) return;
    told = true;
    try { args.onSpent?.(metaOf(usage, args.startedAt)); } catch { /* a failing listener must not reach the turn */ }
  };
  const note = { called: false, count: 0, paid: metadata => {
    if (!metadata || metadata.calls === 0 || !(metadata.costUsd > 0 || metadata.inputTokens > 0 || metadata.outputTokens > 0)) return;
    usage = metadata; tell();
  } };
  const began = Date.now();
  let code = 'served';
  try {
    if (!bundleAnswerEnabled(args?.env)) return null;
    ({ onEvent } = args);
    served = await answer(args, note);
  } catch (error) {
    code = error?.refusal ?? (GATE_CODES.has(error?.code) ? 'gate_refused' : note.called ? 'call_failed' : 'error');
  }
  settled = true;
  tell();
  try { onEvent?.({ event: 'chat_bundle_answer', outcome: code, attempts: note.called ? 1 : 0, count: note.count, latencyMs: Date.now() - began }); } catch { /* a failing listener must not reach the turn */ }
  return served;
}
