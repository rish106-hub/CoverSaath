// Shadow run of the multi-policy comparison card for a committed chat turn (CARD-D1, issue #814).
//
// Why it exists: before any comparison card is shown to a household, the owner needs to see how often the card can fill a cell and from which basis.
// After the turn is committed and its last stream event is sent, the chat service calls this module, which builds every held policy's record,
// runs the verdict engine per policy, maps the results to the card and emits ONE `chat_card_shadow` event of closed codes and counts only
// (no ids, quotes, page numbers or message text). Nothing a user sees changes.
//
// Invariant: nothing here may change the turn. Every failure is swallowed, the whole run is capped at SHADOW_CAP_MS, and the module reads no
// environment and logs nothing itself. The flag value is passed in by the caller.
import { fillQuestionForm } from '../../features/policy-record/question-form.js';
import { buildPolicyRecord } from '../../features/policy-record/build-record.js';
import { decide } from '../../features/policy-record/decide.js';
import { buildCompareCard } from '../../features/policy-record/compare-card.js';
import { SHADOW_CAP_MS, SHADOW_MAX_HOLDINGS, shadowToken, istCivilDate } from './chat-record-path.js';

export const CHAT_CARD_SHADOW_VERSION = 'card-shadow/v1';
export const CARD_SHADOW_CODES = Object.freeze([
  'form_error', 'form_incomplete', 'no_read_grant', 'no_holdings', 'holdings_over_cap', 'no_inputs', 'inputs_failed', 'invalid_card', 'timeout', 'error',
]);

export const cardShadowEnabled = env => env?.CHAT_CARD_SHADOW_ENABLED === 'true';

export function beginCardShadow({ env, message } = {}) {
  if (!cardShadowEnabled(env)) return null;
  const startedMs = Date.now();
  try {
    return { startedMs, filled: fillQuestionForm(message, { env }) };
  } catch {
    return { startedMs, filled: null };
  }
}

// Internal: a check that ends the run early with a closed card code.
class CardStop extends Error {
  constructor(cardCode) { super(cardCode); this.cardCode = cardCode; }
}

async function buildCard(shadow, args) {
  const { filled } = shadow;
  if (filled === null || filled === undefined) throw new CardStop('form_error');
  if (filled.reason !== null || filled.form?.ask !== 'is_covered') throw new CardStop('form_incomplete');
  if (args.mayReadFacts !== true) throw new CardStop('no_read_grant');
  const { holdingIds } = args;
  if (!Array.isArray(holdingIds) || holdingIds.length === 0) throw new CardStop('no_holdings');
  // WHY: a card over a partial household would read as the whole household, so more than the cap refuses instead of truncating.
  if (holdingIds.length > SHADOW_MAX_HOLDINGS) throw new CardStop('holdings_over_cap');
  if (typeof args.cardInputs?.load !== 'function') throw new CardStop('no_inputs');
  let inputs;
  try {
    inputs = await args.cardInputs.load({ householdId: args.householdId, adultId: args.adultId, holdingIds: [...holdingIds] });
  } catch {
    throw new CardStop('inputs_failed');
  }
  if (!Array.isArray(inputs) || inputs.length !== holdingIds.length || inputs.some((input, index) => input?.holding?.id !== holdingIds[index])) {
    throw new CardStop('inputs_failed');
  }
  const today = istCivilDate(typeof args.clock === 'function' ? args.clock() : new Date());
  const results = inputs.map(input => decide(filled.form, buildPolicyRecord(input), today));
  const card = buildCompareCard({ form: filled.form, results, holdingIds });
  if (card === null) throw new CardStop('invalid_card');
  return { cardCode: null, card };
}

function capFor(capMs) {
  return Number.isInteger(capMs) && capMs >= 1 && capMs <= SHADOW_CAP_MS ? capMs : SHADOW_CAP_MS;
}

function countsOf(card) {
  const counts = { mode: null, columns: 0, yes: 0, no: 0, depends: 0, notRead: 0, wording: 0, confirmed: 0, lead: null };
  if (card === null || card === undefined) return counts;
  counts.mode = card.mode;
  counts.columns = card.columns.length;
  for (const cell of card.rows[0].cells) {
    if (cell.state === 'yes') counts.yes += 1;
    else if (cell.state === 'no') counts.no += 1;
    else if (cell.state === 'depends') counts.depends += 1;
    else counts.notRead += 1;
    if (cell.basis === 'wording') counts.wording += 1;
    if (cell.basis === 'user_confirmed') counts.confirmed += 1;
  }
  counts.lead = shadowToken(card.lead?.templateId ?? null);
  return counts;
}

export async function finishCardShadow(shadow, args) {
  if (shadow === null || shadow === undefined) return undefined;
  try {
    const input = args ?? {};
    let timer = null;
    let outcome;
    try {
      const work = buildCard(shadow, input).catch(error => ({ cardCode: error instanceof CardStop ? error.cardCode : 'error', card: null }));
      const cap = new Promise(resolve => { timer = setTimeout(() => resolve({ cardCode: 'timeout', card: null }), capFor(input.capMs)); });
      outcome = await Promise.race([work, cap]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const counts = countsOf(outcome.card);
    const event = {
      event: 'chat_card_shadow',
      version: CHAT_CARD_SHADOW_VERSION,
      cardCode: outcome.cardCode,
      mode: counts.mode,
      columns: counts.columns,
      yes: counts.yes,
      no: counts.no,
      depends: counts.depends,
      notRead: counts.notRead,
      wording: counts.wording,
      confirmed: counts.confirmed,
      lead: counts.lead,
      ms: Math.max(0, Math.round(Date.now() - (Number.isFinite(shadow.startedMs) ? shadow.startedMs : Date.now()))),
    };
    try { input.onEvent?.(event); } catch { /* logging never breaks a turn */ }
  } catch { /* the shadow never breaks a turn */ }
  return undefined;
}
