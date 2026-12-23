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

// WHY: a quote outside 12..160 characters is dropped whole, never cut: a cut can lose an "except" tail.
function cardCitation(found) {
  const quote = typeof found.quote === 'string' && [...found.quote].length >= COMPARE_CARD_QUOTE_MIN && [...found.quote].length <= COMPARE_CARD_QUOTE_MAX ? found.quote : null;
  const documentSha256 = typeof found.documentSha256 === 'string' && SHA256.test(found.documentSha256) ? found.documentSha256 : null;
  return { page: found.page, quote, quoteOmitted: quote === null, documentSha256 };
}

// WHY: the first citation with a real page.
function citationOf(result) {
  const citations = Array.isArray(result.citations) ? result.citations : [];
  const found = citations.find(citation => isObject(citation) && Number.isInteger(citation.page) && citation.page >= 1);
  return found ? cardCitation(found) : null;
}

/**
 * The cited standard-exclusion note of one decide result (CARD-R5, rules N1 to N6 in docs/build/evals/CARD-R5.md), or null.
 * WHY: a note is a cited fact about printed wording, never a verdict, so it is read on its own and can never change a cell's state, reason,
 * basis or citation. Only a note for a term the question asked about, with a real page, is kept; the first such entry wins.
 */
function noteOfResult(result, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return null;
    if ((typeof result.row === 'string' && STOP_ROW.test(result.row)) || result.ask !== 'is_covered') return null;
    if (!Array.isArray(result.notes)) return null;
    const askedKeys = Array.isArray(result.termKeys) ? result.termKeys : [];
    const entry = result.notes.find(candidate => isObject(candidate) && candidate.kind === 'standard_exclusion' && askedKeys.includes(candidate.termKey)
      && Number.isInteger(candidate.page) && candidate.page >= 1);
    if (!entry) return null;
    return { kind: 'standard_exclusion', citation: cardCitation({ page: entry.page, quote: entry.quote, documentSha256: entry.documentSha256 }) };
  } catch {
    return null;
  }
}

/** One covered_excluded cell from one decide result. First matching rule wins (design 4.1, C1 to C13). A cited standard-exclusion note rides along (CARD-R5). */
export function cellFromDecide(result, column, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return notRead(column, 'holding_mismatch');
    const note = noteOfResult(result, holdingId);
    const unread = (column, reason) => ({ ...notRead(column, reason), note });
    if (typeof result.row === 'string' && STOP_ROW.test(result.row)) return unread(column, result.reason);
    if (result.ask !== 'is_covered') return unread(column, 'ask_not_cover');
    const terms = Array.isArray(result.terms) ? result.terms : [];
    const sources = terms.map(term => term?.source);
    if (terms.length === 0 || sources.every(source => source === 'none')) return unread(column, 'no_text');
    const { verdict, reason } = result;
    if (verdict === 'yes' || verdict === 'no') {
      if (result.complete !== true) return unread(column, 'not_complete');
      if (!isToken(reason)) return unread(column, 'reason_unknown');
      if (sources.every(source => source === 'schedule_confirmed')) {
        return { column, state: verdict, reason, basis: 'user_confirmed', citation: null, note };
      }
      if (sources.some(source => typeof source === 'string' && source.startsWith('schedule_'))) return unread(column, 'basis_unknown');
      const citation = citationOf(result);
      if (citation === null) return unread(column, 'no_citation');
      return { column, state: verdict, reason, basis: 'wording', citation, note };
    }
    if (verdict === 'depends') {
      if (DEPENDS_NOT_READ.includes(reason) || (reason === 'guarded' && result.detail === 'guard_flags_unseen')) return unread(column, reason);
      if (terms.some(term => term?.status === 'not_covered')) return unread(column, 'cover_says_not');
      if (DEPENDS_KEPT.includes(reason)) return { column, state: 'depends', reason, basis: null, citation: null, note };
    }
    return unread(column, reason);
  } catch {
    return notRead(column, 'reason_unknown');
  }
}

// Wait-trace states that stop the cell, with the reason shown. Anything else a forged result carries is reason_unknown.
const WAIT_STATE_REASONS = Object.freeze({
  not_read: 'wait_not_read', not_stated: 'wait_not_stated', length_unknown: 'wait_length_unknown', none: 'wait_none_unclear', anchor_missing: 'anchor_missing',
});

/**
 * One waiting_over cell from one decide result's wait trace (CARD-R1, W1 to W11). First matching rule wins. yes only when every wait on the asked
 * terms has ended; no only when one is still running. Both need the wait length confirmed (or reviewed, with a page) and the start date confirmed.
 * A missing member date, an unread wait, a Nil or zero wait, a machine-read length or a printed-only start date is never a yes and never a no.
 */
export function waitCellFromDecide(result, column, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return notRead(column, 'holding_mismatch');
    if (typeof result.row === 'string' && STOP_ROW.test(result.row)) return notRead(column, result.reason);
    if (result.ask !== 'is_covered') return notRead(column, 'ask_not_cover');
    const entries = Array.isArray(result.waits) ? result.waits.filter(isObject) : [];
    if (entries.length === 0) return notRead(column, 'no_wait_found');
    const stopped = entries.find(entry => entry.state !== 'running' && entry.state !== 'ended');
    if (stopped) return notRead(column, WAIT_STATE_REASONS[stopped.state] ?? 'reason_unknown');
    if (entries.some(entry => entry.lengthConfirmed !== true)) return notRead(column, 'wait_unverified');
    if (entries.some(entry => entry.anchorConfirmed !== true)) return notRead(column, 'anchor_printed');
    let basis = 'user_confirmed';
    let citation = null;
    if (!entries.every(entry => entry.source === 'schedule_confirmed')) {
      if (!entries.every(entry => entry.source === 'schedule_confirmed' || entry.source === 'reviewed')) return notRead(column, 'basis_unknown');
      const cited = entries.find(entry => entry.source === 'reviewed' && isObject(entry.citation) && Number.isInteger(entry.citation.page) && entry.citation.page >= 1);
      if (!cited) return notRead(column, 'no_citation');
      basis = 'wording';
      citation = cardCitation(cited.citation);
    }
    if (entries.some(entry => entry.state === 'running')) return { column, state: 'no', reason: 'wait_running', basis, citation, note: null };
    return { column, state: 'yes', reason: 'wait_ended', basis, citation, note: null };
  } catch {
    return notRead(column, 'reason_unknown');
  }
}

// Limit kinds a card cell may call confirmed: a money amount or a share of the sum insured. Anything else (days, counts, text) is never shown.
const LIMIT_KINDS = Object.freeze(['amount', 'percent_of_si']);

/**
 * One limit_payable cell from one decide result (CARD-R2, rules L1 to L10 in docs/build/evals/CARD-R2.md). First matching rule wins.
 * yes means "a limit applies" and only when the limit value itself is confirmed (or reviewed with a page). The cell is never no (we never infer
 * "no limit") and never depends; every other case is not_read with a closed reason. The amount is not in the cell.
 */
export function limitCellFromDecide(result, column, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return notRead(column, 'holding_mismatch');
    if (typeof result.row === 'string' && STOP_ROW.test(result.row)) return notRead(column, result.reason);
    if (result.ask !== 'is_covered') return notRead(column, 'ask_not_cover');
    const terms = Array.isArray(result.terms) ? result.terms : [];
    const sources = terms.map(term => term?.source);
    if (terms.length === 0 || sources.every(source => source === 'none')) return notRead(column, 'no_text');
    const { verdict, reason } = result;
    if (!(verdict === 'yes' && reason === 'covered_limit')) {
      if (reason === 'limit_vs_amount') return notRead(column, 'limit_vs_amount');
      if (typeof reason === 'string' && reason.startsWith('limit_needs_')) return notRead(column, reason);
      return notRead(column, 'no_limit_found');
    }
    if (result.complete !== true) return notRead(column, 'not_complete');
    const limits = (Array.isArray(result.values) ? result.values : []).filter(value => isObject(value) && value.role === 'limit');
    if (limits.length === 0) return notRead(column, 'limit_value_missing');
    if (limits.some(value => value.confirmed !== true)) return notRead(column, 'limit_unverified');
    if (limits.some(value => !LIMIT_KINDS.includes(value.kind) || !Number.isSafeInteger(value.n) || value.n <= 0)) return notRead(column, 'limit_value_unclear');
    if (sources.every(source => source === 'schedule_confirmed')) return { column, state: 'yes', reason: 'limit_confirmed', basis: 'user_confirmed', citation: null, note: null };
    if (sources.some(source => typeof source === 'string' && source.startsWith('schedule_'))) return notRead(column, 'basis_unknown');
    const citation = citationOf(result);
    if (citation === null) return notRead(column, 'no_citation');
    return { column, state: 'yes', reason: 'limit_confirmed', basis: 'wording', citation, note: null };
  } catch {
    return notRead(column, 'reason_unknown');
  }
}

/**
 * One user_share cell from one decide result's share trace (CARD-R3, rules U1 to U11 in docs/build/evals/CARD-R3.md). First matching rule wins.
 * yes means "the household pays a share" and only when every share value is confirmed (or reviewed, with a page) and not conditional. The cell is
 * never no (a covered yes never proves "no share") and never depends; every other case is not_read with a closed reason. The share is not in the cell.
 */
export function shareCellFromDecide(result, column, holdingId) {
  try {
    if (!isObject(result) || result.holdingId !== holdingId) return notRead(column, 'holding_mismatch');
    if (typeof result.row === 'string' && STOP_ROW.test(result.row)) return notRead(column, result.reason);
    if (result.ask !== 'is_covered') return notRead(column, 'ask_not_cover');
    const terms = Array.isArray(result.terms) ? result.terms : [];
    if (terms.length === 0 || terms.map(term => term?.source).every(source => source === 'none')) return notRead(column, 'no_text');
    if (!(result.verdict === 'depends' && result.reason === 'covered_with_share')) {
      return notRead(column, result.verdict === 'yes' ? 'no_share_found' : 'cover_not_settled');
    }
    if (result.complete !== true) return notRead(column, 'not_complete');
    const entries = Array.isArray(result.shares) ? result.shares.filter(isObject) : [];
    if (entries.some(entry => entry.state === 'conflicting' || entry.state === 'unclear')) return notRead(column, 'share_unclear');
    const shares = entries.filter(entry => entry.state === 'share');
    if (shares.length === 0) return notRead(column, 'no_share_found');
    if (shares.some(entry => entry.confirmed !== true)) return notRead(column, 'share_unverified');
    if (shares.some(entry => entry.conditional === true)) return notRead(column, 'share_conditional');
    // WHY: two readings of one share term that disagree are never shown as one share.
    const disagree = shares.some((entry, index) => shares.some((other, otherIndex) => otherIndex > index && other.termKey === entry.termKey && (other.kind !== entry.kind || other.n !== entry.n)));
    if (disagree) return notRead(column, 'share_unclear');
    const applies = { column, state: 'yes', reason: 'share_applies' };
    if (shares.every(entry => entry.source === 'schedule_confirmed')) return { ...applies, basis: 'user_confirmed', citation: null, note: null };
    const cited = shares.find(entry => entry.source === 'reviewed' && isObject(entry.citation) && Number.isInteger(entry.citation.page) && entry.citation.page >= 1);
    if (shares.every(entry => entry.source === 'schedule_confirmed' || entry.source === 'reviewed') && cited) {
      return { ...applies, basis: 'wording', citation: cardCitation(cited.citation), note: null };
    }
    if (shares.some(entry => typeof entry.source === 'string' && entry.source.startsWith('schedule_'))) return notRead(column, 'basis_unknown');
    return notRead(column, 'no_citation');
  } catch {
    return notRead(column, 'reason_unknown');
  }
}

const cellsOfRow = (id, coveredCells, waitCells, limitCells, shareCells, holdingIds) => {
  if (id === 'covered_excluded') return coveredCells;
  if (id === 'waiting_over') return waitCells;
  if (id === 'limit_payable') return limitCells;
  if (id === 'user_share') return shareCells;
  return holdingIds.map((_, index) => notRead(index, COMPARE_CARD_ROW_NOT_BUILT));
};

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
    const waitCells = holdingIds.map((holdingId, index) => waitCellFromDecide(results[index], index, holdingId));
    const limitCells = holdingIds.map((holdingId, index) => limitCellFromDecide(results[index], index, holdingId));
    const shareCells = holdingIds.map((holdingId, index) => shareCellFromDecide(results[index], index, holdingId));
    const rowIds = single ? [COMPARE_CARD_ROW_IDS[0]] : COMPARE_CARD_ROW_IDS;
    const rows = rowIds.map(id => ({
      id,
      cells: cellsOfRow(id, coveredCells, waitCells, limitCells, shareCells, holdingIds),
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
