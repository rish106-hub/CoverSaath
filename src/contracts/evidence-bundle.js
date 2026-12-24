// Evidence bundle contract (evidence-bundle/v1): the one typed, cited shape that later chat stages read for a question.
// It exists so that an item without a real citation, or claiming more trust than its source gives, can never pass as evidence.
// Pure data and validation: no I/O, no clock, and errors are closed codes that never carry values or ids.
import { MACHINE_TRUST, TERM_GROUPS, TERM_STATUS, TERM_VALUE, isTermKey, validateTermValue } from './policy-terms.js';
import { isPolicyFactKey } from './policy-facts.js';
import { ANSWER_CARD_VERDICTS } from './answer-card.js';

const deepFreeze = value => {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
};

export const EVIDENCE_BUNDLE_CONTRACT = 'evidence-bundle/v1';
export const BUNDLE_SLOTS = deepFreeze([
  'policy_terms', 'schedule_facts', 'household', 'insurer_process', 'irdai_rules', 'computed', 'verdicts', 'hospital_network', 'insurer_ratios',
]);
export const BUNDLE_PLUGGABLE_SLOTS = deepFreeze(['hospital_network', 'insurer_ratios']);
export const BUNDLE_SLOT_STATUS = deepFreeze(['ok', 'empty', 'failed', 'not_configured']);
export const BUNDLE_EMPTY_REASONS = deepFreeze([
  'no_document', 'no_wording', 'not_printed', 'not_declared', 'not_on_topic', 'uncited', 'conflicting', 'unreadable',
]);
export const BUNDLE_FAILED_REASONS = deepFreeze(['source_error', 'timeout', 'gate_refused', 'truncated']);
export const BUNDLE_PROCESS_FACT_KEYS = deepFreeze([
  'network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline',
]);
// Written literally: a contract imports no feature module. A test fails if the engine's codes or the rule ids drift from these.
const PROCESS_REASON_KEYS = [
  'ped_wait_not_served', 'wait_not_served', 'excluded_all', 'excluded_on_cover', 'member_not_covered', 'cashless_here', 'not_cashless_here',
  'si_exhausted', 'si_left_low', 'balance_on_other', 'room_cap_deduction', 'cb_loss_avoided', 'protect_family_floater', 'group_ends_soon',
  'group_first_day_one', 'priority_money', 'priority_hassle', 'priority_future', 'default_priority_money', 'under_cash_comfort',
  'no_cash_comfort_answer', 'emergency_cashless_first', 'future_high_cost_risk', 'govt_scheme_rules', 'copay_cost',
].map(code => `reason.${code}`);
// Regulator items carry the IRDAI circular's own limit, never a per-product reading. FOR LEGAL REVIEW.
export const BUNDLE_REGULATOR_RULE_KEYS = deepFreeze([
  'free_look_period', 'grace_period_monthly', 'grace_period_other', 'moratorium_period', 'cashless_decision_time',
  'discharge_authorisation_time', 'portability_existing_insurer_reply', 'portability_acquiring_insurer_decision',
]);

const HOUSEHOLD_KEYS = ['relation', 'insured_since', 'age_band', 'declared_condition'];
const PROCESS_KEYS = [...BUNDLE_PROCESS_FACT_KEYS, 'route', 'contact', ...PROCESS_REASON_KEYS];
export const BUNDLE_KEYS_BY_SLOT = deepFreeze({
  policy_terms: isTermKey,
  schedule_facts: isPolicyFactKey,
  household: HOUSEHOLD_KEYS,
  insurer_process: PROCESS_KEYS,
  irdai_rules: [...TERM_GROUPS.exclusion, ...BUNDLE_REGULATOR_RULE_KEYS],
  computed: ['wait_end_date', 'wait_days_left', 'limit_amount', 'your_share_amount'],
  verdicts: key => isTermKey(key) || isPolicyFactKey(key),
  hospital_network: ['network_hospital'],
  insurer_ratios: ['claim_settlement_ratio', 'incurred_claims_ratio', 'complaints_ratio'],
});

export const BUNDLE_SOURCE_KINDS = deepFreeze([
  'own_schedule', 'insurer_wording', 'reviewed_term', 'term_read', 'household_record', 'insurer_contact', 'irdai_rule', 'computed',
  'code_verdict', 'hospital_network', 'insurer_ratio',
]);
// Weakest first: derived items take the lowest position among their inputs.
export const BUNDLE_TRUST = deepFreeze(['unknown', 'conflicting', 'extracted_unverified', 'regulator_standard', 'user_confirmed', 'reviewed']);

const rule = (slots, trust, provenance) => ({ slots, trust: [...trust], provenance });
const PUBLISHED_TRUST = ['reviewed', 'extracted_unverified'];
export const BUNDLE_SOURCE_RULES = deepFreeze({
  own_schedule: rule(['schedule_facts', 'insurer_process'], MACHINE_TRUST, ['page']),
  insurer_wording: rule(['policy_terms', 'schedule_facts', 'insurer_process'], MACHINE_TRUST, ['page']),
  term_read: rule(['policy_terms'], MACHINE_TRUST, ['page']),
  reviewed_term: rule(['policy_terms', 'schedule_facts', 'insurer_process'], ['reviewed'], ['page']),
  household_record: rule(['household', 'schedule_facts', 'insurer_process'], ['user_confirmed', ...MACHINE_TRUST], ['page', 'source']),
  insurer_contact: rule(['insurer_process'], PUBLISHED_TRUST, ['page', 'source']),
  irdai_rule: rule(['irdai_rules'], ['regulator_standard'], ['page', 'source']),
  computed: rule(['computed', 'insurer_process'], BUNDLE_TRUST, ['computed']),
  code_verdict: rule(['verdicts'], BUNDLE_TRUST, ['computed']),
  hospital_network: rule(['hospital_network'], PUBLISHED_TRUST, ['source']),
  insurer_ratio: rule(['insurer_ratios'], PUBLISHED_TRUST, ['source']),
});
// A document-read item always belongs to one holding.
const HOLDING_BOUND = ['own_schedule', 'insurer_wording', 'term_read', 'reviewed_term'];

// ai-authority.js resolution state -> the item source kind that state may produce.
export const BUNDLE_AUTHORITY_ITEMS = deepFreeze({
  calculated: 'computed', reported: null, proven: null, dynamic: null, unknown: null, extracted_unverified: null, conflicting: null,
  not_permitted: null,
});

export const BUNDLE_ERROR_CODES = deepFreeze([
  'BAD_BASIS', 'BAD_BUNDLE_SHAPE', 'BAD_CONTRACT', 'BAD_DERIVED_TRUST', 'BAD_GAP', 'BAD_ITEM_HOLDING', 'BAD_ITEM_ID', 'BAD_ITEM_KEY',
  'BAD_ITEM_MEMBER', 'BAD_ITEM_SHAPE', 'BAD_ITEM_SLOT', 'BAD_ITEM_STATUS', 'BAD_PROVENANCE', 'BAD_QUESTION', 'BAD_SCOPE', 'BAD_SCOPE_KEY',
  'BAD_SLOT_SHAPE', 'BAD_SLOT_STATE', 'BAD_SOURCE_KIND', 'BAD_TEXT_LIST', 'BAD_TRUST', 'BAD_VALUE', 'BAD_VERDICT', 'COMPUTED_INPUT_CYCLE',
  'COMPUTED_INPUT_MISSING', 'LIMIT_EXCEEDED', 'MISSING_GAP', 'SOURCE_HOLDING_MISSING', 'SOURCE_PROVENANCE_MISMATCH', 'SOURCE_SLOT_MISMATCH',
  'SOURCE_TRUST_MISMATCH', 'UNREADABLE_INPUT',
]);

const BUNDLE_KEYS = ['contract', 'question', 'scope', 'slots', 'gaps'];
const ITEM_KEYS = [
  'id', 'slot', 'sourceKind', 'holdingId', 'memberId', 'key', 'scopeKey', 'status', 'value', 'conditions', 'exceptions', 'provenance', 'trust',
  'basis',
];
const VERDICTS = ANSWER_CARD_VERDICTS.filter(verdict => verdict !== 'unknown');
const FIRM_VERDICTS = ['covered', 'not_covered', 'partly_covered'];
const PRINTED_VERDICTS = ['covered', 'not_covered'];
const VERDICT_RULE_PREFIXES = ['fact_verdict:', 'clause_verdict:', 'decide:'];
const BASIS_PREFIX = { as_printed: 'fact_verdict:', printed_clause: 'clause_verdict:' };
const MAX_ITEMS_PER_SLOT = 200;
const MAX_GAPS = 500;
const MAX_SCALAR_N = 1_000_000;

const isPlainObject = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
// Reflect.ownKeys so that symbol, non-enumerable and own "__proto__" keys all count as extra.
const hasExactKeys = (value, keys) => {
  if (!isPlainObject(value)) return false;
  const own = Reflect.ownKeys(value);
  return own.length === keys.length && keys.every(key => own.includes(key));
};
// Lengths are code points, matching how producers cut quotes.
const isText = (value, max) => typeof value === 'string' && value.length >= 1 && [...value].length <= max;
const isUniqueList = (value, accepts) => {
  if (!Array.isArray(value)) return false;
  const entries = Array.from(value);
  return entries.every(accepts) && new Set(entries).size === entries.length;
};
const isIsoDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  // Round trip rejects dates such as 30 February that Date would roll forward.
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const isScalarN = n => Number.isInteger(n) && !Object.is(n, -0) && n >= 0 && n <= MAX_SCALAR_N;
const acceptsKey = (slot, key) => {
  const accepted = BUNDLE_KEYS_BY_SLOT[slot];
  return typeof accepted === 'function' ? accepted(key) === true : accepted.includes(key);
};

const basisPointsOrHours = unit => value => hasExactKeys(value, ['kind', 'n', 'unit', 'per'])
  && isScalarN(value.n) && value.unit === unit && value.per === null;
const textValue = value => hasExactKeys(value, ['kind', 'text']) && isText(value.text, 600);
const EXTRA_VALUE_CHECKS = {
  percent: basisPointsOrHours('basis_points'),
  hours: basisPointsOrHours('hours'),
  date: value => hasExactKeys(value, ['kind', 'iso']) && isIsoDate(value.iso),
  date_range: value => hasExactKeys(value, ['kind', 'startIso', 'endIso']) && isIsoDate(value.startIso) && isIsoDate(value.endIso)
    && value.startIso <= value.endIso,
  bool: value => hasExactKeys(value, ['kind', 'v']) && typeof value.v === 'boolean',
  name: textValue,
  text: textValue,
  verdict: value => hasExactKeys(value, ['kind', 'v']) && VERDICTS.includes(value.v),
};

const isValidValue = item => {
  const { value, status, sourceKind } = item;
  if (!isPlainObject(value)) return false;
  const { kind } = value;
  // A verdict is only ever produced by code, and code verdicts say nothing else.
  if ((kind === 'verdict') !== (sourceKind === 'code_verdict')) return false;
  if (typeof kind === 'string' && Object.hasOwn(EXTRA_VALUE_CHECKS, kind)) return EXTRA_VALUE_CHECKS[kind](value);
  if (!TERM_VALUE.kinds.includes(kind) || !validateTermValue(value).ok) return false;
  return kind !== 'none' || status !== null;
};

const provenanceType = provenance => {
  if (hasExactKeys(provenance, ['page', 'quote'])) {
    const { page, quote } = provenance;
    return Number.isInteger(page) && page >= 1 && isText(quote, 600) && quote.trim() !== '' ? 'page' : null;
  }
  if (hasExactKeys(provenance, ['source', 'year'])) {
    const { source, year } = provenance;
    return isText(source, 200) && Number.isInteger(year) && year >= 1990 && year <= 2100 ? 'source' : null;
  }
  if (hasExactKeys(provenance, ['computedFrom', 'rule'])) {
    const { computedFrom, rule: ruleName } = provenance;
    return isUniqueList(computedFrom, id => typeof id === 'string') && computedFrom.length >= 1 && computedFrom.length <= 50
      && isText(ruleName, 120) ? 'computed' : null;
  }
  return null;
};

const checkQuestion = (question, codes) => {
  const valid = hasExactKeys(question, ['intent', 'factKeys', 'termKeys']) && typeof question.intent === 'string'
    && /^[a-z][a-z_]{1,40}$/.test(question.intent) && isUniqueList(question.factKeys, isPolicyFactKey)
    && isUniqueList(question.termKeys, isTermKey);
  if (!valid) codes.add('BAD_QUESTION');
};

const checkScope = (scope, codes) => {
  const isId = id => isText(id, 128);
  const valid = hasExactKeys(scope, ['holdingIds', 'memberIds']) && isUniqueList(scope.holdingIds, isId)
    && isUniqueList(scope.memberIds, isId);
  if (!valid) codes.add('BAD_SCOPE');
  return valid ? { holdingIds: new Set(scope.holdingIds), memberIds: new Set(scope.memberIds) }
    : { holdingIds: new Set(), memberIds: new Set() };
};

const checkTextList = (list, codes) => {
  if (!Array.isArray(list) || list.length > 20 || !Array.from(list).every(entry => isText(entry, 300))) codes.add('BAD_TEXT_LIST');
};

const checkSourceRule = (item, type, codes) => {
  if (!BUNDLE_SOURCE_KINDS.includes(item.sourceKind)) {
    codes.add('BAD_SOURCE_KIND');
    return;
  }
  const source = BUNDLE_SOURCE_RULES[item.sourceKind];
  if (!source.slots.includes(item.slot)) codes.add('SOURCE_SLOT_MISMATCH');
  if (!source.trust.includes(item.trust)) codes.add('SOURCE_TRUST_MISMATCH');
  if (type !== null && !source.provenance.includes(type)) codes.add('SOURCE_PROVENANCE_MISMATCH');
  if (HOLDING_BOUND.includes(item.sourceKind) && item.holdingId === null) codes.add('SOURCE_HOLDING_MISSING');
  // A regulator page is a page of this holding's document; a circular citation belongs to no holding.
  if (item.sourceKind === 'irdai_rule' && ((type === 'page' && item.holdingId === null) || (type === 'source' && item.holdingId !== null))) {
    codes.add('SOURCE_PROVENANCE_MISMATCH');
  }
};

const checkItem = (item, slot, scope, codes) => {
  if (!hasExactKeys(item, ITEM_KEYS)) {
    codes.add('BAD_ITEM_SHAPE');
    return false;
  }
  const match = typeof item.id === 'string' ? /^eb:([a-z_]+):[1-9][0-9]*$/.exec(item.id) : null;
  if (!match || match[1] !== item.slot) codes.add('BAD_ITEM_ID');
  if (item.slot !== slot) codes.add('BAD_ITEM_SLOT');
  if (item.holdingId !== null && !scope.holdingIds.has(item.holdingId)) codes.add('BAD_ITEM_HOLDING');
  if (item.memberId !== null && !scope.memberIds.has(item.memberId)) codes.add('BAD_ITEM_MEMBER');
  if (!acceptsKey(slot, item.key)) codes.add('BAD_ITEM_KEY');
  if (typeof item.scopeKey !== 'string' || !/^[a-z0-9_.]{0,60}$/.test(item.scopeKey)) codes.add('BAD_SCOPE_KEY');
  if (item.status !== null && (!TERM_STATUS.includes(item.status) || (slot !== 'policy_terms' && slot !== 'irdai_rules'))) {
    codes.add('BAD_ITEM_STATUS');
  }
  if (!isValidValue(item)) codes.add('BAD_VALUE');
  checkTextList(item.conditions, codes);
  checkTextList(item.exceptions, codes);
  const type = provenanceType(item.provenance);
  if (type === null) codes.add('BAD_PROVENANCE');
  if (!BUNDLE_TRUST.includes(item.trust)) codes.add('BAD_TRUST');
  if (item.basis !== null && (item.sourceKind !== 'code_verdict' || !Object.hasOwn(BASIS_PREFIX, item.basis))) codes.add('BAD_BASIS');
  checkSourceRule(item, type, codes);
  return true;
};

// True when any input, direct or through other derived items, is a regulator rule.
const restsOnRegulator = (item, byId, seen = new Set()) => (item.provenance.computedFrom ?? []).some(id => {
  const input = byId.get(id);
  if (!input || seen.has(id)) return false;
  seen.add(id);
  return input.sourceKind === 'irdai_rule' || restsOnRegulator(input, byId, seen);
});

const checkVerdict = (item, inputs, byId, codes) => {
  const ruleName = item.provenance.rule;
  const verdict = item.value?.v;
  if (!VERDICT_RULE_PREFIXES.some(prefix => ruleName.startsWith(prefix))) codes.add('BAD_VERDICT');
  if (item.basis !== null && Object.hasOwn(BASIS_PREFIX, item.basis)
    && (!ruleName.startsWith(BASIS_PREFIX[item.basis]) || !PRINTED_VERDICTS.includes(verdict))) codes.add('BAD_BASIS');
  if (!FIRM_VERDICTS.includes(verdict)) return;
  if (restsOnRegulator(item, byId)) codes.add('BAD_VERDICT');
  if (item.basis === null && inputs.some(input => input.trust !== 'user_confirmed' && input.trust !== 'reviewed')) codes.add('BAD_VERDICT');
};

const hasCycle = byId => {
  const state = new Map();
  const visit = id => {
    if (state.get(id) === 'done') return false;
    if (state.get(id) === 'open') return true;
    state.set(id, 'open');
    const found = (byId.get(id)?.provenance.computedFrom ?? []).some(visit);
    state.set(id, 'done');
    return found;
  };
  return [...byId.keys()].some(visit);
};

const checkDerived = (items, byId, codes) => {
  const derived = items.filter(item => provenanceType(item.provenance) === 'computed');
  for (const item of derived) {
    const inputs = item.provenance.computedFrom.map(id => byId.get(id));
    if (inputs.some(input => input === undefined)) {
      codes.add('COMPUTED_INPUT_MISSING');
      continue;
    }
    const weakest = Math.min(...inputs.map(input => BUNDLE_TRUST.indexOf(input.trust)));
    if (item.trust !== BUNDLE_TRUST[weakest]) codes.add('BAD_DERIVED_TRUST');
  }
  if (hasCycle(byId)) {
    codes.add('COMPUTED_INPUT_CYCLE');
    return;
  }
  for (const item of derived) {
    if (item.sourceKind !== 'code_verdict') continue;
    const inputs = item.provenance.computedFrom.map(id => byId.get(id)).filter(Boolean);
    checkVerdict(item, inputs, byId, codes);
  }
};

const checkGap = (gap, scope, codes) => {
  const valid = hasExactKeys(gap, ['slot', 'holdingId', 'key', 'reason']) && BUNDLE_SLOTS.includes(gap.slot)
    && (gap.holdingId === null || scope.holdingIds.has(gap.holdingId))
    && (gap.key === null || acceptsKey(gap.slot, gap.key))
    && (BUNDLE_EMPTY_REASONS.includes(gap.reason) || BUNDLE_FAILED_REASONS.includes(gap.reason));
  if (!valid) codes.add('BAD_GAP');
};

const isValidSlotState = ({ status, reason, items }) => {
  if (status === 'ok') return reason === null && items.length >= 1;
  if (status === 'empty') return BUNDLE_EMPTY_REASONS.includes(reason) && items.length === 0;
  if (status === 'failed') return BUNDLE_FAILED_REASONS.includes(reason) && items.length === 0;
  return status === 'not_configured' && reason === null && items.length === 0;
};

const collectErrors = (bundle, codes) => {
  if (!hasExactKeys(bundle, BUNDLE_KEYS)) {
    codes.add('BAD_BUNDLE_SHAPE');
    return;
  }
  const { contract, question, slots, gaps } = bundle;
  if (contract !== EVIDENCE_BUNDLE_CONTRACT) codes.add('BAD_CONTRACT');
  checkQuestion(question, codes);
  const scope = checkScope(bundle.scope, codes);
  if (!hasExactKeys(slots, BUNDLE_SLOTS) || !Array.isArray(gaps)) {
    codes.add('BAD_BUNDLE_SHAPE');
    return;
  }
  if (gaps.length > MAX_GAPS) {
    codes.add('LIMIT_EXCEEDED');
    return;
  }
  const gapList = Array.from(gaps);
  gapList.forEach(gap => checkGap(gap, scope, codes));

  const items = [];
  const byId = new Map();
  for (const slot of BUNDLE_SLOTS) {
    const entry = slots[slot];
    if (!hasExactKeys(entry, ['status', 'reason', 'items']) || !Array.isArray(entry.items)) {
      codes.add('BAD_SLOT_SHAPE');
      continue;
    }
    if (entry.items.length > MAX_ITEMS_PER_SLOT) {
      codes.add('LIMIT_EXCEEDED');
      continue;
    }
    if (!isValidSlotState(entry)) codes.add('BAD_SLOT_STATE');
    const slotGaps = gapList.filter(gap => gap?.slot === slot);
    if ((entry.status === 'empty' || entry.status === 'failed') && !slotGaps.some(gap => gap.reason === entry.reason)) {
      codes.add('MISSING_GAP');
    }
    if (entry.status === 'not_configured' && slotGaps.length > 0) codes.add('BAD_GAP');
    for (const item of Array.from(entry.items)) {
      if (!checkItem(item, slot, scope, codes)) continue;
      if (byId.has(item.id)) codes.add('BAD_ITEM_ID');
      byId.set(item.id, item);
      items.push(item);
    }
  }
  // Graph rules need every item to have a readable provenance.
  if (items.every(item => provenanceType(item.provenance) !== null)) checkDerived(items, byId, codes);
};

export function validateEvidenceBundle(bundle) {
  const codes = new Set();
  try {
    collectErrors(bundle, codes);
  } catch {
    // Hostile input (throwing getter, revoked proxy, unbounded recursion) is a refusal, never an exception.
    codes.add('UNREADABLE_INPUT');
  }
  return Object.freeze({ ok: codes.size === 0, errors: Object.freeze([...codes].sort()) });
}

export function emptyEvidenceBundle({ question, scope } = {}) {
  return deepFreeze({
    contract: EVIDENCE_BUNDLE_CONTRACT,
    question: { intent: question?.intent, factKeys: [...(question?.factKeys ?? [])], termKeys: [...(question?.termKeys ?? [])] },
    scope: { holdingIds: [...(scope?.holdingIds ?? [])], memberIds: [...(scope?.memberIds ?? [])] },
    slots: Object.fromEntries(BUNDLE_SLOTS.map(slot => [slot, { status: 'not_configured', reason: null, items: [] }])),
    gaps: [],
  });
}
