import { createHash } from 'node:crypto';
import { ANSWER_CARD_CONTRACT, ANSWER_CARD_LIMITS, ANSWER_CARD_VERDICTS, isValidView, ANSWER_CARD_SOURCE_STATUSES, ANSWER_CARD_SOURCE_TIERS } from '../../contracts/answer-card.js';
import { INSURER_UNCHECKED_LABEL } from '../../features/insurance-rules/fact-source-label.js';
import { guardAnswerCard } from '../../features/chat-answer-guard/index.js';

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
const withLabel = (source, label) => (label === undefined ? source : { ...source, label });

/**
 * Rule results in the guard's shape, keyed by ruleResultId, from pedWaitingFor-shaped results
 * ({ ruleResultId, verdict, state, coveredFrom, values, inputs }). Only verdict, values and inputs reach the guard.
 */
function ruleResultMap(ruleResults) {
  const map = {};
  for (const rule of Array.isArray(ruleResults) ? ruleResults : []) {
    if (typeof rule?.ruleResultId !== 'string' || !rule.ruleResultId || Object.hasOwn(map, rule.ruleResultId)) continue;
    map[rule.ruleResultId] = { verdict: rule.verdict, values: Array.isArray(rule.values) ? rule.values : [], inputs: Array.isArray(rule.inputs) ? rule.inputs : [] };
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

/** Headline = the first sentence (or the start of it), explanation = what follows, both within the card limits. */
export function splitAnswerText(text) {
  const clean = squash(text);
  const end = clean.search(/[.!?](\s|$)/);
  let headline = end > 0 && end < ANSWER_CARD_LIMITS.headline ? clean.slice(0, end + 1) : clean.slice(0, ANSWER_CARD_LIMITS.headline);
  if (headline.length === ANSWER_CARD_LIMITS.headline && clean.length > headline.length) {
    const space = headline.lastIndexOf(' ', ANSWER_CARD_LIMITS.headline - 4);
    headline = `${headline.slice(0, space > 20 ? space : ANSWER_CARD_LIMITS.headline - 4).trim()}...`;
    return { headline, explanation: quoteFrom(clean, ANSWER_CARD_LIMITS.explanation) };
  }
  return { headline: headline || "Your documents don't say.", explanation: quoteFrom(clean.slice(headline.length), ANSWER_CARD_LIMITS.explanation) };
}

/**
 * Builds the card draft and the guard's evidence map from a finished turn.
 *   wording:   [{ documentId, page, ref, text, tier }]  the clause window or passage text the answer rests on
 *   facts:     [{ factId, factKey, status, tier, documentId, page, quote, valueText }]
 * Optional per wording item and fact: `view` ({ documentId, page } or null) and `label` (chip text, at most 60 characters).
 *   ruleResults: pedWaitingFor-shaped results. The card verdict is a rule's verdict only when a rule result with a decided verdict
 *                backs it (and equals `verdict` when the caller names one); otherwise it stays 'unknown'.
 *   conditions:  [{ kind, text, sourceIds, ruleResultId? }] passed through; the guard checks citations and numbers (C1, C3).
 */
export function buildTurnCardDraft({ status, text, wording = [], facts = [], actions = [], ruleResults = [], conditions = [], verdict = null }) {
  const evidence = {};
  const sources = [];
  for (const item of wording) {
    if (sources.length >= ANSWER_CARD_LIMITS.sources || !squash(item.text)) continue;
    const id = `w-${sha(`${item.documentId}|${item.page}|${item.ref}`).slice(0, 16)}`;
    if (evidence[id]) continue;
    evidence[id] = { text: item.text, values: [], factIds: [] };
    sources.push(withLabel({ id, factIds: [], tier: tierOf(item.tier), status: 'extracted_unverified', view: viewOf(item.view), page: item.page ?? null, clause: null, quote: quoteFrom(item.text) }, labelOf(item.label)));
  }
  for (const fact of facts) {
    if (sources.length >= ANSWER_CARD_LIMITS.sources) break;
    // ADR 0036: an unchecked insurer fact rests on the insurer's own words only; the formatted value never stands in for the quote.
    const insurerUnchecked = fact.tier === 'ida_wording' && fact.status === 'extracted_unverified';
    const evidenceText = insurerUnchecked ? String(fact.quote ?? '') : [fact.quote, fact.valueText].filter(Boolean).join(' ');
    if (!squash(evidenceText)) continue;
    const id = `f-${sha(String(fact.factId)).slice(0, 16)}`;
    if (evidence[id]) continue;
    evidence[id] = { text: evidenceText, values: [], factIds: [String(fact.factId)] };
    sources.push(withLabel({ id, factIds: [String(fact.factId)], tier: tierOf(fact.tier), status: statusOf(fact.status), view: viewOf(fact.view), page: fact.page ?? null, clause: null, quote: quoteFrom(fact.quote || fact.valueText) }, labelOf(fact.label)));
  }
  const found = status === 'evidence_found' && sources.length > 0;
  const split = splitAnswerText(text);
  const { headline } = split;
  let { explanation } = split;
  let answer = String(text ?? '');
  // ADR 0036 D7: a card that rests on an unchecked insurer fact always carries the canonical label, added by code (never left to model
  // text, which may drop it). It goes after the model's explanation, which is shortened to make room within the card limit.
  if (found && sources.some(source => source.tier === 'ida_wording' && source.status === 'extracted_unverified')) {
    const label = `${INSURER_UNCHECKED_LABEL}.`;
    if (!explanation.includes(INSURER_UNCHECKED_LABEL)) explanation = [quoteFrom(explanation, ANSWER_CARD_LIMITS.explanation - label.length - 1), label].filter(Boolean).join(' ');
    if (!answer.includes(INSURER_UNCHECKED_LABEL)) answer = `${answer} ${label}`.trim();
  }
  const rules = ruleResultMap(ruleResults);
  // Deterministic code owns the verdict: it is never taken from the caller alone. Without a decided rule result it stays 'unknown'.
  const backing = found
    ? Object.entries(rules).find(([, rule]) => rule.verdict !== 'unknown' && ANSWER_CARD_VERDICTS.includes(rule.verdict) && (verdict == null || verdict === rule.verdict))
    : undefined;
  const card = {
    contract: ANSWER_CARD_CONTRACT,
    status: found ? 'evidence_found' : 'unknown',
    // Without a backing rule result the card never claims covered / not covered: the wording is shown with its sources.
    verdict: backing ? backing[1].verdict : 'unknown',
    ruleResultId: backing ? backing[0] : null,
    headline,
    explanation,
    conditions: found && Array.isArray(conditions) ? conditions : [],
    sources: found ? sources : [],
    gaps: [],
    // A caller-supplied action (a contact reference, never a value) is kept only on a found card; the guard resolves and checks it (C10).
    actions: found ? actions : [{ kind: 'call_insurer', label: 'Call the number on your policy card' }],
    followups: [],
    speech: null,
    answer,
    legalReview: 'pending',
  };
  return { card, evidence: found ? evidence : {}, ruleResults: found ? rules : {} };
}

/** Builds, guards and returns { card, released, failedChecks }. `card` is always a guard-released card (never the raw draft). */
export function guardTurnAnswer(turn, { contacts = {} } = {}) {
  const { card, evidence, ruleResults } = buildTurnCardDraft(turn);
  const result = guardAnswerCard({ card, evidence, ruleResults, mode: 'text', contacts });
  return { card: result.card, released: result.released, failedChecks: result.released ? [] : result.failedChecks };
}
