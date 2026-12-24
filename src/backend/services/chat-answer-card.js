import { createHash } from 'node:crypto';
import { ANSWER_CARD_CONTRACT, ANSWER_CARD_LIMIT_VERDICT, ANSWER_CARD_LIMITS, ANSWER_CARD_VERDICT_LEADS, ASK_FOLLOWUP_LABEL, ANSWER_CARD_VERDICTS, FINAL_CLAIM_DECISION_LINE, isValidClarifications, isValidView, isValidChoice, ANSWER_CARD_SOURCE_STATUSES, ANSWER_CARD_SOURCE_TIERS } from '../../contracts/answer-card.js';
import { AS_PRINTED_CHIP, INSURER_UNCHECKED_LABEL, NOT_CONFIRMED_CHIP, OWN_UNCONFIRMED_CHIP } from '../../features/insurance-rules/fact-source-label.js';
import { guardAnswerCard, unknownCard } from '../../features/chat-answer-guard/index.js';
import { extractNumbers, isGrounded, toCanonicalValues } from '../../features/chat-answer-guard/number-normaliser.js';
import { quoteAround } from '../../features/insurance-rules/quote-window.js';

// Chat v1 turn -> answer-card/v1 (architecture v1 section 4, PR 138). Deterministic: the card is assembled by code from what
// the turn already holds (answer text, the clause window or passage the answer rests on, the facts used with their quote) and is
// released ONLY through guardAnswerCard. Nothing is streamed or stored before the guard runs. A dropped card becomes the fixed
// "documents don't say" card, and its text replaces the turn text everywhere (fail closed). Copy is pending legal review.
//
// Evidence for the guard is the exact text each source points at: the clause window, the passage text, or a fact's verbatim quote
// plus its formatted value. Numbers in the headline and explanation must be found there (C3), quotes must be exact (C2), and the
// guard's phrase, identifier and contact checks run over every text in the card.

const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
const squash = text => String(text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
const tierOf = value => (ANSWER_CARD_SOURCE_TIERS.includes(value) ? value : 'own_pdf');
const statusOf = value => (ANSWER_CARD_SOURCE_STATUSES.includes(value) ? value : 'extracted_unverified');

// A source `view` is only ever a caller-resolved { documentId, page } pointer (T3.5 resolves it); anything else becomes null.
const viewOf = value => (isValidView(value) ? { documentId: value.documentId, page: value.page } : null);
const labelOf = value => (typeof value === 'string' && value.trim() && value.trim().length <= ANSWER_CARD_LIMITS.label ? value.trim() : undefined);
// Choices are caller-built from the holding's open conflict record (T3.6c); anything that does not validate is dropped, never repaired.
const choicesOf = value => (Array.isArray(value) ? value.filter(isValidChoice).slice(0, ANSWER_CARD_LIMITS.choices).map(({ conflictId, factId, label, page }) => ({ conflictId, factId, label, page })) : []);
const withLabel = (source, label) => (label === undefined ? source : { ...source, label });
// `holdingId` rides on a card source only when the caller names one (taken from the stored line or fact row, never guessed).
const withHolding = (source, holdingId) => (typeof holdingId === 'string' && holdingId.length > 0 ? { ...source, holdingId } : source);

/**
 * Rule results in the guard's shape, keyed by ruleResultId, from pedWaitingFor-shaped results
 * ({ ruleResultId, verdict, state, coveredFrom, values, inputs }). Only verdict, values and inputs reach the guard.
 */
function ruleResultMap(ruleResults) {
  const map = {};
  for (const rule of Array.isArray(ruleResults) ? ruleResults : []) {
    if (typeof rule?.ruleResultId !== 'string' || !rule.ruleResultId || Object.hasOwn(map, rule.ruleResultId)) continue;
    // #570: a limit class rides on the rule only when it is a known one; the card copies it from here and guard C4 checks it against the card.
    map[rule.ruleResultId] = { verdict: rule.verdict, values: Array.isArray(rule.values) ? rule.values : [], inputs: Array.isArray(rule.inputs) ? rule.inputs : [],
      ...(Object.hasOwn(ANSWER_CARD_LIMIT_VERDICT, rule.limit) ? { limit: rule.limit } : {}) };
  }
  return map;
}

/** A quote the guard can match exactly: the start of the evidence text, cut at a word boundary within the quote limit. */
export function quoteFrom(text, limit = ANSWER_CARD_LIMITS.quote) {
  const clean = squash(text);
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, limit);
  const space = cut.lastIndexOf(' ');
  return (space > limit / 2 ? cut.slice(0, space) : cut).trim();
}

/**
 * The explanation window of an answer text. Same cut as quoteFrom; the one repair: a cut that falls mid-text and leaves a bare number at the end
 * ("PED wait 1095" with " days" cut off) is trimmed back, because the guard reads a bare number as money and would drop the whole card (#736).
 * Trim back to the last sentence end inside the window; with none, drop the number and the separator before it. Every other cut is unchanged.
 */
function explanationWindow(text) {
  const limit = ANSWER_CARD_LIMITS.explanation;
  const cut = quoteFrom(text, limit);
  const full = squash(text);
  const tail = cut.trimEnd();
  // Only a cut ending on a bare unit-less number is repaired; a date ("17 Jun 2029") is a whole value and stays as cut.
  if (full.length <= limit || !/\d[\d,]*(?:\.\d+)?$/.test(tail) || /\b\d{1,2} [A-Z][a-z]{2,8} \d{4}$/.test(tail)) return cut;
  const sentenceEnd = Math.max(tail.lastIndexOf('. '), tail.lastIndexOf('\n'));
  const repaired = sentenceEnd > 0 ? tail.slice(0, sentenceEnd + 1).trim() : tail.replace(/\d[\d,]*(?:\.\d+)?$/, '').replace(/[\s:,;-]+$/, '');
  // A repair that leaves nothing, or a dangling currency marker ("Rs." from "Rs. 5000"), is worse than the original cut.
  if (repaired === '' || /(?:Rs\.?|₹|INR)\s*$/.test(repaired)) return cut;
  return repaired;
}

/** Headline = the first sentence (or the start of it), explanation = what follows, both within the card limits. */
export function splitAnswerText(text) {
  const clean = squash(text);
  const end = clean.search(/[.!?](\s|$)/);
  let headline = end > 0 && end < ANSWER_CARD_LIMITS.headline ? clean.slice(0, end + 1) : clean.slice(0, ANSWER_CARD_LIMITS.headline);
  if (headline.length === ANSWER_CARD_LIMITS.headline && clean.length > headline.length) {
    const space = headline.lastIndexOf(' ', ANSWER_CARD_LIMITS.headline - 4);
    headline = `${headline.slice(0, space > 20 ? space : ANSWER_CARD_LIMITS.headline - 4).trim()}...`;
    return { headline, explanation: explanationWindow(clean) };
  }
  return { headline: headline || "Your documents don't say.", explanation: explanationWindow(clean.slice(headline.length)) };
}

/**
 * Conditions in the card's shape. A caller may name the wording item a condition rests on by `ref` instead of a card source id; a condition that
 * resolves to no source on the card is left out (C1 would drop the whole card for an uncited condition). Extra caller keys never reach the card.
 */
function citedConditions(conditions, sourceIdByRef) {
  const out = [];
  for (const condition of Array.isArray(conditions) ? conditions : []) {
    const sourceIds = Array.isArray(condition?.sourceIds) ? condition.sourceIds : sourceIdByRef.has(condition?.ref) ? [sourceIdByRef.get(condition.ref)] : [];
    if (sourceIds.length === 0) continue;
    out.push({ kind: condition.kind, text: condition.text, sourceIds, ...(condition.ruleResultId ? { ruleResultId: condition.ruleResultId } : {}) });
  }
  return out.slice(0, ANSWER_CARD_LIMITS.conditions);
}

/** The model headline when it fits the card and every number in it is grounded in the answer or the evidence; null otherwise. */
function usableHeadline(candidate, answer, evidence) {
  const headline = squash(candidate);
  if (!headline || headline.length > ANSWER_CARD_LIMITS.headline) return null;
  const pool = [...extractNumbers(answer), ...Object.values(evidence).flatMap(entry => [...extractNumbers(entry.text), ...toCanonicalValues(entry.values)])];
  return extractNumbers(headline).every(number => isGrounded(number, pool)) ? headline : null;
}

/**
 * Builds the card draft and the guard's evidence map from a finished turn.
 *   wording:   [{ documentId, page, ref, text, tier }]  the clause window or passage text the answer rests on
 *   focus:     lower-case terms and numbers of the question; an own-PDF wording quote is chosen around them (quote-window.js)
 *   facts:     [{ factId, factKey, status, tier, documentId, page, quote, valueText }]
 * Optional per wording item and fact: `view` ({ documentId, page } or null) and `label` (chip text, at most 60 characters).
 *   ruleResults: pedWaitingFor-shaped results. The card verdict is a rule's verdict only when a rule result with a decided verdict
 *                backs it (and equals `verdict` when the caller names one); otherwise it stays 'unknown'.
 *   choices:     [{ conflictId, factId, label, page }] one per reading of an open conflict (at least 2 or none)
 *   conditions:  [{ kind, text, sourceIds | ref, ruleResultId? }] (ref names a wording item);  the guard checks citations and numbers (C1, C3).
 *   verdictLead: true adds the code-owned lead of the card's final verdict ("Yes." / "No." / "Depends - check with your insurer.") before the text.
 *                No lead on an `unknown` card. The headline and explanation are split from the text WITHOUT the lead.
 *   caseQuestion: S2 case question; with claimNote and an unknown verdict the line is still appended to the answer text (not to card.claimNote).
 *   claimNote:   true adds the fixed claim line to the card (`claimNote`) and at the end of the answer, on a card that has a verdict.
 *   headline:    optional model headline. Used as the card headline only when every number in it is in the answer or in the evidence
 *                (N10, same number rules as guard C3, through number-normaliser.js); otherwise it is dropped and the first sentence stands.
 */
export function buildTurnCardDraft({ status, text, wording = [], facts = [], actions = [], ruleResults = [], conditions = [], verdict = null, focus = [], choices = [], clarifications = null, headline: modelHeadline = null, verdictLead = false, claimNote = false, caseQuestion = false, codeRuleId = null }) {
  const evidence = {};
  const sources = [];
  const sourceIdByRef = new Map();
  for (const item of wording) {
    if (sources.length >= ANSWER_CARD_LIMITS.sources || !squash(item.text)) continue;
    const id = `w-${sha(`${item.documentId}|${item.page}|${item.ref}`).slice(0, 16)}`;
    if (evidence[id]) continue;
    sourceIdByRef.set(item.ref, id);
    evidence[id] = { text: item.text, values: [], factIds: [] };
    const tier = tierOf(item.tier);
    // A caller-supplied label wins; otherwise code sets the status chip (never in the answer prose).
    const defaultLabel = tier === 'ida_wording' ? INSURER_UNCHECKED_LABEL : tier === 'own_pdf' ? AS_PRINTED_CHIP : undefined;
    // Own-PDF wording quotes the span that answers the question, not the window start. quoteAround returns an exact substring of the
    // squashed text (guard C2 quote_exact) and falls back to the window start when no term matches, so the card is never dropped for it.
    // Other tiers (insurer, memory) keep the start-of-text quote.
    const quote = tier === 'own_pdf' ? quoteAround(item.text, focus).quote : quoteFrom(item.text);
    sources.push(withHolding(withLabel({ id, factIds: [], tier, status: 'extracted_unverified', view: viewOf(item.view), page: item.page ?? null, clause: null, quote }, labelOf(item.label) ?? defaultLabel), item.holdingId));
  }
  for (const fact of facts) {
    if (sources.length >= ANSWER_CARD_LIMITS.sources) break;
    // An unchecked insurer fact rests on the insurer's own words only; the formatted value never stands in for the quote.
    const insurerUnchecked = fact.tier === 'ida_wording' && fact.status === 'extracted_unverified';
    const evidenceText = insurerUnchecked ? String(fact.quote ?? '') : [fact.quote, fact.valueText].filter(Boolean).join(' ');
    if (!squash(evidenceText)) continue;
    const id = `f-${sha(String(fact.factId)).slice(0, 16)}`;
    if (evidence[id]) continue;
    evidence[id] = { text: evidenceText, values: [], factIds: [String(fact.factId)] };
    const tier = tierOf(fact.tier);
    const status = statusOf(fact.status);
    // The status shows as a label on the source (never in the answer prose).
    const defaultLabel = insurerUnchecked ? INSURER_UNCHECKED_LABEL : fact.notConfirmed ? NOT_CONFIRMED_CHIP : tier === 'own_pdf' && status === 'extracted_unverified' ? OWN_UNCONFIRMED_CHIP : undefined;
    sources.push(withHolding(withLabel({ id, factIds: [String(fact.factId)], tier, status, view: viewOf(fact.view), page: fact.page ?? null, clause: null, quote: quoteFrom(fact.quote || fact.valueText) }, labelOf(fact.label) ?? defaultLabel), fact.holdingId));
  }
  const found = status === 'evidence_found' && sources.length > 0;
  const split = splitAnswerText(text);
  let answer = String(text ?? '');
  const headline = usableHeadline(modelHeadline, answer, evidence) ?? split.headline;
  const { explanation } = split;
  const rules = ruleResultMap(ruleResults);
  // Deterministic code owns the verdict: it is never taken from the caller alone. Without a decided rule result it stays 'unknown'.
  const backing = found
    ? Object.entries(rules).find(([, rule]) => rule.verdict !== 'unknown' && ANSWER_CARD_VERDICTS.includes(rule.verdict) && (verdict == null || verdict === rule.verdict))
    : undefined;
  const finalVerdict = backing ? backing[1].verdict : 'unknown';
  // The lead and the claim line come from the final card verdict only, so the lead and the verdict cannot disagree. Without either option the answer is the text, untouched.
  if (verdictLead && finalVerdict !== 'unknown') answer = `${ANSWER_CARD_VERDICT_LEADS[finalVerdict]} ${answer}`;
  if (claimNote && finalVerdict !== 'unknown') answer = `${answer}\n\n${FINAL_CLAIM_DECISION_LINE}`;
  // S2: a case question with no decided verdict still ends with the claim line in the answer text (card.claimNote stays unset), so it never reads as a claim promise.
  else if (claimNote && caseQuestion) answer = `${answer}\n\n${FINAL_CLAIM_DECISION_LINE}`;
  const card = {
    contract: ANSWER_CARD_CONTRACT,
    status: found ? 'evidence_found' : 'unknown',
    // Without a backing rule result the card never claims covered / not covered: the wording is shown with its sources.
    verdict: finalVerdict,
    // A code-computed rule (claim route) may be named by the caller, but only as a rule that decides no verdict: the card stays 'unknown' and the guard grounds its numbers on the rule's values.
    ruleResultId: backing ? backing[0] : (found && codeRuleId && rules[codeRuleId]?.verdict === 'unknown' ? codeRuleId : null),
    headline,
    explanation,
    conditions: found ? citedConditions(conditions, sourceIdByRef) : [],
    sources: found ? sources : [],
    gaps: [],
    // A caller-supplied action (a contact reference, never a value) is kept only on a found card; the guard resolves and checks it (C10).
    actions: found ? actions : [{ kind: 'ask_followup', label: ASK_FOLLOWUP_LABEL }],
    followups: [],
    speech: null,
    answer,
    legalReview: 'pending',
  };
  // #570: optional limit class, copied only from the backing rule result and only when it pairs with the final verdict, so every other card keeps its exact shape.
  if (backing && Object.hasOwn(ANSWER_CARD_LIMIT_VERDICT, backing[1].limit) && ANSWER_CARD_LIMIT_VERDICT[backing[1].limit] === finalVerdict) card.limit = backing[1].limit;
  // Optional field: set only when there are choices, so every other card keeps its exact shape.
  const offered = choicesOf(choices);
  if (offered.length >= 2) card.choices = offered;
  if (isValidClarifications(clarifications)) card.clarifications = structuredClone(clarifications);
  if (claimNote && finalVerdict !== 'unknown') card.claimNote = FINAL_CLAIM_DECISION_LINE;
  return { card, evidence: found ? evidence : {}, ruleResults: found ? rules : {} };
}

/** Builds, guards and returns { card, released, failedChecks }. `card` is always a guard-released card (never the raw draft). */
export function guardTurnAnswer(turn, { contacts = {}, holdingScope = null } = {}) {
  // A turn narrowed to named holdings (#844) is dropped whole when any evidence belongs to another: an answer resting on it cannot be repaired.
  const outOfScope = item => typeof item.holdingId === 'string' && !holdingScope.includes(item.holdingId);
  if (holdingScope?.length > 0 && [...(turn.wording ?? []), ...(turn.facts ?? [])].some(outOfScope)) return { card: unknownCard(), released: false, failedChecks: ['holding_scope'] };
  let { card, evidence, ruleResults } = buildTurnCardDraft(turn);
  let result = guardAnswerCard({ card, evidence, ruleResults, mode: 'text', contacts });
  // A model headline that the guard refuses (banned phrase, certainty) must not drop an otherwise good card: retry once with the first sentence.
  if (!result.released && turn.headline) {
    ({ card, evidence, ruleResults } = buildTurnCardDraft({ ...turn, headline: null }));
    result = guardAnswerCard({ card, evidence, ruleResults, mode: 'text', contacts });
  }
  return { card: result.card, released: result.released, failedChecks: result.released ? [] : result.failedChecks };
}
