// Maps verdict-engine results to the cells of the multi-policy comparison card (CARD-D1, issue #814).
//
// Why it exists: the engine speaks in verdicts and reason codes; the card may show only what a household can safely read as "this policy says X".
// Every rule below errs toward `not_read`: an empty cell beats a wrong cell. Pure and total: no function here throws.
import {
  POLICY_COMPARE_CARD_CONTRACT, COMPARE_CARD_MAX_COLUMNS, COMPARE_CARD_ROW_IDS, COMPARE_CARD_COLUMN_LABELS, COMPARE_CARD_SINGLE_LABEL,
  COMPARE_CARD_QUOTE_MAX, COMPARE_CARD_QUOTE_MIN, COMPARE_CARD_ROW_NOT_BUILT, renderCompareLead, validatePolicyCompareCard, freezePolicyCompareCard,
} from '../../contracts/policy-compare-card.js';

const TOKEN = /^[A-Za-z0-9_.:/-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const STOP_ROW = /^P0[1-6]$/;

// Depends reasons that mean "the engine could not read it": shown as an empty cell, never as "it depends".
export const DEPENDS_NOT_READ = Object.freeze([
  'unverified', 'no_rule', 'not_stated', 'form_invalid', 'ask_not_handled', 'bad_today', 'record_incomplete', 'ask_term_mismatch', 'member_ambiguous',
  'member_not_on_holding', 'no_holding', 'holding_missing', 'multi_holding',
]);
// Depends reasons that name a real condition: shown as "it depends on a condition".
export const DEPENDS_KEPT = Object.freeze([
  'conflict', 'guarded', 'addon_unknown', 'wait_running', 'wait_date_unknown', 'wait_not_read', 'wait_anchor_unconfirmed', 'ped_listed',
  'limit_needs_plan_variant', 'limit_needs_si_band', 'limit_needs_age_band', 'limit_needs_zone', 'limit_needs_member_type', 'limit_needs_addon_required',
  'limit_needs_condition', 'covered_with_share', 'category_not_item', 'limit_vs_amount', 'mixed_terms',
]);
// Reasons the engine can attach to a yes or no.
export const YES_NO_REASONS = Object.freeze(['member_excluded', 'excluded', 'addon_not_bought', 'covered_limit', 'covered', 'value_stated']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isToken = value => typeof value === 'string' && TOKEN.test(value);

const notRead = (column, reason) => ({ column, state: 'not_read', reason: isToken(reason) ? reason : 'reason_unknown', basis: null, citation: null, note: null });

// WHY: the first citation with a real page. A quote outside 12..160 characters is dropped whole, never cut: a cut can lose an "except" tail.
function citationOf(result) {
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const found = citations.find(citation => isObject(citation) && Number.isInteger(citation.page) && citation.page >= 1);
  if (!found) return null;
  const quote = typeof found.quote === 'string' && [...found.quote].length >= COMPARE_CARD_QUOTE_MIN && [...found.quote].length <= COMPARE_CARD_QUOTE_MAX ? found.quote : null;
  const documentSha256 = typeof found.documentSha256 === 'string' && SHA256.test(found.documentSha256) ? found.documentSha256 : null;
  return { page: found.page, quote, quoteOmitted: quote === null, documentSha256 };
}

/** One covered_excluded cell from one decide result. First matching rule wins (design 4.1, C1 to C13). */
export function cellFromDecide(result, column, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return notRead(column, 'holding_mismatch');
    if (typeof result.row === 'string' && STOP_ROW.test(result.row)) return notRead(column, result.reason);
    if (result.ask !== 'is_covered') return notRead(column, 'ask_not_cover');
    const terms = Array.isArray(result.terms) ? result.terms : [];
    const sources = terms.map(term => term?.source);
    if (terms.length === 0 || sources.every(source => source === 'none')) return notRead(column, 'no_text');
    const { verdict, reason } = result;
    if (verdict === 'yes' || verdict === 'no') {
      if (result.complete !== true) return notRead(column, 'not_complete');
      if (!isToken(reason)) return notRead(column, 'reason_unknown');
      if (sources.every(source => source === 'schedule_confirmed')) {
        return { column, state: verdict, reason, basis: 'user_confirmed', citation: null, note: null };
      }
      if (sources.some(source => typeof source === 'string' && source.startsWith('schedule_'))) return notRead(column, 'basis_unknown');
      const citation = citationOf(result);
      if (citation === null) return notRead(column, 'no_citation');
      return { column, state: verdict, reason, basis: 'wording', citation, note: null };
    }
    if (verdict === 'depends') {
      if (DEPENDS_NOT_READ.includes(reason) || (reason === 'guarded' && result.detail === 'guard_flags_unseen')) return notRead(column, reason);
      if (terms.some(term => term?.status === 'not_covered')) return notRead(column, 'cover_says_not');
      if (DEPENDS_KEPT.includes(reason)) return { column, state: 'depends', reason, basis: null, citation: null, note: null };
    }
    return notRead(column, reason);
  } catch {
    return notRead(column, 'reason_unknown');
  }
}

/**
 * The card of one question over the household's holdings, in holdingIds order. Returns a deep-frozen valid card, or null when the inputs are
 * unusable (not an is_covered form, not 1 to 5 unique holding ids, results of another length, an invalid card). Never throws.
 */
export function buildCompareCard({ form, results, holdingIds } = {}) {
  try {
    if (!isObject(form) || form.ask !== 'is_covered') return null;
    if (!Array.isArray(holdingIds) || holdingIds.length < 1 || holdingIds.length > COMPARE_CARD_MAX_COLUMNS) return null;
    if (!holdingIds.every(id => typeof id === 'string' && id !== '') || new Set(holdingIds).size !== holdingIds.length) return null;
    if (!Array.isArray(results) || results.length !== holdingIds.length) return null;
    const termKeys = Array.isArray(form.term_keys) ? form.term_keys : [];
    if (termKeys.length < 1 || termKeys.length > 3 || !termKeys.every(isToken)) return null;
    const single = holdingIds.length === 1;
    const columns = holdingIds.map((holdingId, index) => ({ index, holdingId, label: single ? COMPARE_CARD_SINGLE_LABEL : COMPARE_CARD_COLUMN_LABELS[index] }));
    const coveredCells = holdingIds.map((holdingId, index) => cellFromDecide(results[index], index, holdingId));
    const rowIds = single ? [COMPARE_CARD_ROW_IDS[0]] : COMPARE_CARD_ROW_IDS;
    const rows = rowIds.map(id => ({
      id,
      cells: id === 'covered_excluded' ? coveredCells : holdingIds.map((_, index) => notRead(index, COMPARE_CARD_ROW_NOT_BUILT)),
    }));
    const engineVersion = isObject(results[0]) && isToken(results[0].engineVersion) ? results[0].engineVersion : null;
    const card = {
      contract: POLICY_COMPARE_CARD_CONTRACT, mode: single ? 'single' : 'compare', engineVersion,
      question: { ask: 'is_covered', termKeys: [...termKeys], member: isToken(form.member) ? form.member : 'unspecified' },
      columns, rows, lead: null, legalReview: true,
    };
    card.lead = renderCompareLead(card);
    if (!validatePolicyCompareCard(card).valid) return null;
    return freezePolicyCompareCard(card);
  } catch {
    return null;
  }
}
