// Shadow run of the typed policy record and the verdict engine for a committed chat turn (TPR S3, W7).
//
// Why it exists: before the code verdict engine may serve answers, the owner needs to see how often it agrees with the answer
// users actually got. After the turn is committed and its last stream event is sent, the chat service calls this module, which
// fills the question form by code, builds each in-scope holding's record, runs the engine and emits ONE `chat_record_shadow`
// event made of closed-list codes only (no message text, ids, numbers or quotes).
//
// Invariant: nothing here may change the turn. Every failure is swallowed, the whole run is capped at SHADOW_CAP_MS, and the
// module reads no environment and logs nothing itself. The flag value is passed in by the caller.
import { fillQuestionForm } from '../../features/policy-record/question-form.js';
import { buildPolicyRecord } from '../../features/policy-record/build-record.js';
import { decide } from '../../features/policy-record/decide.js';
import { combineHoldings } from '../../features/policy-record/combine-holdings.js';
import { openedMemoryFact } from './memory-fact-rows.js';

export const CHAT_RECORD_SHADOW_VERSION = 'shadow/v1';
export const SHADOW_CAP_MS = 2000;
export const SHADOW_MAX_HOLDINGS = 5;

const TOKEN_PATTERN = /^[A-Za-z0-9_.:/-]{1,64}$/;
const MAX_LIST_TOKENS = 10;
const IST_OFFSET_MINUTES = 330;

export const chatRecordShadowEnabled = env => env?.CHAT_RECORD_SHADOW_ENABLED === 'true';

// Closed-list guard for every string that reaches the event: anything else (free text, ids with spaces) becomes 'invalid'.
export function shadowToken(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : 'invalid';
}

const tokenList = list => (Array.isArray(list) ? list.slice(0, MAX_LIST_TOKENS).map(shadowToken) : []);

export function istCivilDate(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MINUTES * 60000);
  const pad = (number, width = 2) => String(number).padStart(width, '0');
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

export function beginRecordShadow({ env, message } = {}) {
  if (!chatRecordShadowEnabled(env)) return null;
  const startedMs = Date.now();
  try {
    return { startedMs, filled: fillQuestionForm(message, { env }) };
  } catch {
    return { startedMs, filled: null };
  }
}

export function shadowMismatch({ compared, newVerdict, oldVerdict }) {
  if (compared !== true) return 'not_compared';
  const decided = newVerdict === 'yes' || newVerdict === 'no';
  if (newVerdict === 'yes' && oldVerdict === 'covered') return 'same';
  if (newVerdict === 'no' && oldVerdict === 'not_covered') return 'same';
  if (newVerdict === 'depends' && (oldVerdict === 'depends' || oldVerdict === 'partly_covered')) return 'same';
  if ((newVerdict === 'yes' && oldVerdict === 'not_covered') || (newVerdict === 'no' && oldVerdict === 'covered')) return 'opposite';
  if (decided && (oldVerdict === 'depends' || oldVerdict === 'partly_covered' || oldVerdict === 'unknown')) return 'new_only';
  if (newVerdict === 'depends' && (oldVerdict === 'covered' || oldVerdict === 'not_covered')) return 'old_only';
  if (newVerdict === 'depends' && oldVerdict === 'unknown') return 'both_open';
  return 'not_compared';
}

// Internal: a check that ends the run early with a closed record code.
class ShadowStop extends Error {
  constructor(recordCode) { super(recordCode); this.recordCode = recordCode; }
}

export async function loadByDefault({ memoryFacts, holdingMemberRepository, householdId, adultId, holdingIds }) {
  const loaded = [];
  for (const holdingId of holdingIds) {
    const { facts } = await memoryFacts.listCurrent({ householdId, adultId, holdingId });
    const { members } = await holdingMemberRepository.list({ householdId, adultId, holdingId });
    loaded.push({ holding: { id: holdingId }, memoryFacts: facts.map(openedMemoryFact), members, productTerms: null });
  }
  return loaded;
}

function pickLoader({ recordInputs, memoryFacts, holdingMemberRepository, householdId, adultId }) {
  if (typeof recordInputs?.load === 'function') return holdingIds => recordInputs.load({ householdId, adultId, holdingIds });
  if (memoryFacts && holdingMemberRepository) return holdingIds => loadByDefault({ memoryFacts, holdingMemberRepository, householdId, adultId, holdingIds });
  return null;
}

async function computeVerdict(shadow, args) {
  const { filled } = shadow;
  if (filled === null || filled === undefined) throw new ShadowStop('form_error');
  if (args.mayReadFacts !== true) throw new ShadowStop('no_read_grant');
  const { holdingIds } = args;
  if (!Array.isArray(holdingIds) || holdingIds.length === 0) throw new ShadowStop('no_holdings');
  const load = pickLoader(args);
  if (load === null) throw new ShadowStop('no_inputs');
  const wanted = holdingIds.slice(0, SHADOW_MAX_HOLDINGS);
  let inputs;
  try {
    inputs = await load(wanted);
  } catch {
    throw new ShadowStop('inputs_failed');
  }
  if (!Array.isArray(inputs) || inputs.length !== wanted.length) throw new ShadowStop('inputs_failed');
  const today = istCivilDate(typeof args.clock === 'function' ? args.clock() : new Date());
  const records = inputs.map(input => buildPolicyRecord(input));
  const results = records.map(record => decide(filled.form, record, today));
  const card = combineHoldings(filled.form, results, holdingIds.length);
  const gaps = [...new Set(results.flatMap(result => (Array.isArray(result?.gaps) ? result.gaps : [])))].sort();
  return {
    recordCode: null,
    recordComplete: records.every(record => record?.complete === true),
    newVerdict: shadowToken(card?.verdict),
    newReason: shadowToken(card?.reason),
    newRow: results.length === 1 ? shadowToken(results[0]?.row) : null,
    newComplete: typeof card?.complete === 'boolean' ? card.complete : null,
    gaps: tokenList(gaps),
  };
}

const EMPTY_VERDICT = Object.freeze({ recordComplete: null, newVerdict: null, newReason: null, newRow: null, newComplete: null, gaps: [] });

function capFor(recordInputs) {
  const override = recordInputs?.capMs;
  return Number.isInteger(override) && override >= 1 && override <= SHADOW_CAP_MS ? override : SHADOW_CAP_MS;
}

export async function finishRecordShadow(shadow, args) {
  if (shadow === null || shadow === undefined) return undefined;
  try {
    const input = args ?? {};
    let timer = null;
    let outcome;
    try {
      const work = computeVerdict(shadow, input).catch(error => ({ ...EMPTY_VERDICT, recordCode: error instanceof ShadowStop ? error.recordCode : 'error' }));
      const cap = new Promise(resolve => { timer = setTimeout(() => resolve({ ...EMPTY_VERDICT, recordCode: 'timeout' }), capFor(input.recordInputs)); });
      outcome = await Promise.race([work, cap]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const { filled } = shadow;
    const form = filled?.form;
    const oldVerdict = shadowToken(input.served?.verdict);
    const compared = filled?.reason === null && form?.ask === 'is_covered' && outcome.recordCode === null;
    const event = {
      event: 'chat_record_shadow',
      version: CHAT_RECORD_SHADOW_VERSION,
      form: filled === null || filled === undefined ? 'error' : filled.reason === null ? 'complete' : 'incomplete',
      formReason: shadowToken(filled?.reason),
      formPath: shadowToken(filled?.path),
      ask: shadowToken(form?.ask),
      termKeys: tokenList(form?.term_keys),
      recordCode: outcome.recordCode,
      holdings: Array.isArray(input.holdingIds) ? input.holdingIds.length : 0,
      recordComplete: outcome.recordComplete,
      newVerdict: outcome.newVerdict,
      newReason: outcome.newReason,
      newRow: outcome.newRow,
      newComplete: outcome.newComplete,
      gaps: outcome.gaps,
      oldVerdict,
      oldSource: shadowToken(input.served?.source),
      oldFallback: shadowToken(input.served?.fallback),
      mismatch: shadowMismatch({ compared, newVerdict: outcome.newVerdict, oldVerdict }),
      ms: Math.max(0, Math.round(Date.now() - (Number.isFinite(shadow.startedMs) ? shadow.startedMs : Date.now()))),
    };
    try { input.onEvent?.(event); } catch { /* logging never breaks a turn */ }
  } catch { /* the shadow never breaks a turn */ }
  return undefined;
}
