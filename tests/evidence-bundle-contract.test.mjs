// Contract tests for src/contracts/evidence-bundle.js: every enum value is accepted, one bad value per list is rejected,
// and each validator rule has a reject row that pins the exact error codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as contract from '../src/contracts/evidence-bundle.js';
import { TERM_GROUPS, TERM_KEYS, TERM_STATUS } from '../src/contracts/policy-terms.js';
import { POLICY_FACT_KEY_NAMES } from '../src/contracts/policy-facts.js';
import { AI_AUTHORITY_MATRIX } from '../src/contracts/ai-authority.js';
import { CLAIM_REASON_CODES } from '../src/features/insurance-rules/claim-route.js';
import { IRDAI_PROCESS_RULES } from '../src/features/policy-record/product-read/irdai-process-rules.js';

const {
  BUNDLE_SLOTS, BUNDLE_PLUGGABLE_SLOTS, BUNDLE_SLOT_STATUS, BUNDLE_EMPTY_REASONS, BUNDLE_FAILED_REASONS, BUNDLE_PROCESS_FACT_KEYS,
  BUNDLE_KEYS_BY_SLOT, BUNDLE_REGULATOR_RULE_KEYS, BUNDLE_SOURCE_KINDS, BUNDLE_SOURCE_RULES, BUNDLE_TRUST, BUNDLE_AUTHORITY_ITEMS,
  BUNDLE_ERROR_CODES, EVIDENCE_BUNDLE_CONTRACT, validateEvidenceBundle, emptyEvidenceBundle,
} = contract;

const PROVENANCE = {
  page: { page: 2, quote: 'Synthetic printed line' },
  source: { source: 'Synthetic circular, para 1', year: 2024 },
};
const DEFAULT_KEY = {
  policy_terms: 'cover.maternity', schedule_facts: 'sum_insured', household: 'relation', insurer_process: 'network_type',
  irdai_rules: 'free_look_period', computed: 'limit_amount', verdicts: 'cover.maternity', hospital_network: 'network_hospital',
  insurer_ratios: 'claim_settlement_ratio',
};

const item = (overrides = {}) => {
  const slot = overrides.slot ?? 'schedule_facts';
  return {
    id: `eb:${slot}:1`, slot, sourceKind: 'own_schedule', holdingId: 'h1', memberId: null, key: DEFAULT_KEY[slot], scopeKey: '',
    status: null, value: { kind: 'bool', v: true }, conditions: [], exceptions: [], provenance: { ...PROVENANCE.page },
    trust: 'extracted_unverified', basis: null, ...overrides,
  };
};

// Puts the items into their slots and records a gap for every slot override that is empty or failed.
const bundleOf = (items = [], { gaps = [], slots = {} } = {}) => {
  const bundle = structuredClone(emptyEvidenceBundle({
    question: { intent: 'coverage_check', factKeys: ['sum_insured'], termKeys: ['cover.maternity'] },
    scope: { holdingIds: ['h1'], memberIds: ['m1'] },
  }));
  for (const entry of items) {
    bundle.slots[entry.slot].status = 'ok';
    bundle.slots[entry.slot].items.push(entry);
  }
  Object.assign(bundle.slots, slots);
  bundle.gaps = gaps;
  return bundle;
};

const assertOk = (bundle, label = 'valid bundle') => assert.deepEqual(validateEvidenceBundle(bundle), { ok: true, errors: [] }, label);
const assertErrors = (bundle, errors, label = errors.join()) => assert.deepEqual(validateEvidenceBundle(bundle), { ok: false, errors }, label);

const input = (overrides = {}) => item({ sourceKind: 'household_record', trust: 'user_confirmed', ...overrides });
const derived = (sourceKind, from, trust, overrides = {}) => item({
  slot: sourceKind === 'code_verdict' ? 'verdicts' : 'computed', sourceKind, trust,
  value: sourceKind === 'code_verdict' ? { kind: 'verdict', v: 'covered' } : { kind: 'bool', v: true },
  provenance: { computedFrom: from, rule: sourceKind === 'code_verdict' ? 'decide:synthetic' : 'synthetic_rule' }, ...overrides,
});

test('empty bundle is valid, frozen, with every slot not_configured', () => {
  const bundle = emptyEvidenceBundle({ question: { intent: 'coverage_check', factKeys: [], termKeys: [] }, scope: { holdingIds: [], memberIds: [] } });
  assertOk(bundle);
  assert.equal(bundle.contract, EVIDENCE_BUNDLE_CONTRACT);
  assert.ok(Object.isFrozen(bundle.slots.computed.items));
  for (const slot of [...BUNDLE_SLOTS, ...BUNDLE_PLUGGABLE_SLOTS]) assert.equal(bundle.slots[slot].status, 'not_configured');
});

test('constants are frozen and exports follow the naming rule', () => {
  for (const [name, value] of Object.entries(contract)) {
    assert.match(name, /^(BUNDLE_|EVIDENCE_BUNDLE_|validateEvidenceBundle$|emptyEvidenceBundle$)/);
    if (typeof value === 'object') assert.ok(Object.isFrozen(value), name);
  }
  assert.ok(Object.isFrozen(BUNDLE_SOURCE_RULES.computed.trust));
  assert.equal(new Set(BUNDLE_ERROR_CODES).size, BUNDLE_ERROR_CODES.length);
});

test('drift: reason keys equal the engine codes and regulator keys equal the rule ids', () => {
  const reasons = BUNDLE_KEYS_BY_SLOT.insurer_process.filter(key => key.startsWith('reason.'));
  assert.deepEqual(reasons, CLAIM_REASON_CODES.map(code => `reason.${code.toLowerCase()}`));
  assert.deepEqual([...BUNDLE_REGULATOR_RULE_KEYS], Object.keys(IRDAI_PROCESS_RULES));
});

test('authority table has one row per resolution state', () => {
  const states = [...AI_AUTHORITY_MATRIX.modelOutput.parameterResolutionStates, ...AI_AUTHORITY_MATRIX.modelOutput.forbiddenParameterResolutionStates];
  assert.deepEqual(Object.keys(BUNDLE_AUTHORITY_ITEMS).sort(), states.sort());
  for (const [state, kind] of Object.entries(BUNDLE_AUTHORITY_ITEMS)) assert.equal(kind, state === 'calculated' ? 'computed' : null, state);
});

test('every slot status and reason is accepted, and one bad value per list is rejected', () => {
  assert.deepEqual([...BUNDLE_SLOT_STATUS], ['ok', 'empty', 'failed', 'not_configured']);
  const gap = reason => ({ slot: 'household', holdingId: 'h1', key: null, reason });
  for (const reason of BUNDLE_EMPTY_REASONS) assertOk(bundleOf([], { gaps: [gap(reason)], slots: { household: { status: 'empty', reason, items: [] } } }), reason);
  for (const reason of BUNDLE_FAILED_REASONS) assertOk(bundleOf([], { gaps: [gap(reason)], slots: { household: { status: 'failed', reason, items: [] } } }), reason);
  assertErrors(bundleOf([], { slots: { household: { status: 'maybe', reason: null, items: [] } } }), ['BAD_SLOT_STATE']);
  assertErrors(bundleOf([], { gaps: [gap('nope')], slots: { household: { status: 'empty', reason: 'nope', items: [] } } }), ['BAD_GAP', 'BAD_SLOT_STATE']);
  assertErrors(bundleOf([], { gaps: [gap('timeout')], slots: { household: { status: 'empty', reason: 'timeout', items: [] } } }), ['BAD_SLOT_STATE']);
});

test('every key of every closed list is accepted and one bad key per slot is rejected', () => {
  assert.deepEqual([...BUNDLE_PROCESS_FACT_KEYS].filter(key => !POLICY_FACT_KEY_NAMES.includes(key)), []);
  const lists = {
    ...BUNDLE_KEYS_BY_SLOT, policy_terms: TERM_KEYS, schedule_facts: POLICY_FACT_KEY_NAMES, verdicts: [...TERM_KEYS, ...POLICY_FACT_KEY_NAMES],
  };
  assert.deepEqual([...BUNDLE_KEYS_BY_SLOT.irdai_rules], [...TERM_GROUPS.exclusion, ...BUNDLE_REGULATOR_RULE_KEYS]);
  for (const slot of BUNDLE_SLOTS) {
    for (const key of lists[slot]) {
      const gap = { slot, holdingId: null, key, reason: 'uncited' };
      assertOk(bundleOf([], { gaps: [gap], slots: { [slot]: { status: 'empty', reason: 'uncited', items: [] } } }), `${slot} ${key}`);
    }
    const bad = { slot, holdingId: null, key: 'constructor', reason: 'uncited' };
    assertErrors(bundleOf([], { gaps: [bad], slots: { [slot]: { status: 'empty', reason: 'uncited', items: [] } } }), ['BAD_GAP'], slot);
  }
  assertErrors(bundleOf([item({ key: 'not_a_key' })]), ['BAD_ITEM_KEY']);
});

test('every sourceKind x trust pair follows the table', () => {
  for (const sourceKind of BUNDLE_SOURCE_KINDS) {
    const rules = BUNDLE_SOURCE_RULES[sourceKind];
    const slot = rules.slots[0];
    for (const trust of BUNDLE_TRUST) {
      let items;
      if (rules.provenance[0] === 'computed') {
        // The derived item needs an input that really carries the trust under test.
        let base = item({ slot: 'household', sourceKind: 'household_record', trust });
        if (trust === 'regulator_standard') {
          base = item({ slot: 'irdai_rules', sourceKind: 'irdai_rule', holdingId: null, trust, provenance: PROVENANCE.source });
        }
        if (trust === 'reviewed') base = item({ sourceKind: 'reviewed_term', trust });
        const value = sourceKind === 'code_verdict' ? { kind: 'verdict', v: 'depends' } : { kind: 'bool', v: true };
        items = [base, derived(sourceKind, [base.id], trust, { value })];
      } else {
        const provenance = PROVENANCE[rules.provenance.includes('page') && sourceKind !== 'irdai_rule' ? 'page' : 'source'];
        items = [item({ slot, sourceKind, trust, provenance, holdingId: sourceKind === 'irdai_rule' ? null : 'h1' })];
      }
      const allowed = rules.trust.includes(trust);
      if (allowed) assertOk(bundleOf(items), `${sourceKind} ${trust}`);
      else assertErrors(bundleOf(items), ['SOURCE_TRUST_MISMATCH'], `${sourceKind} ${trust}`);
    }
  }
  assertErrors(bundleOf([item({ trust: 'certain' })]), ['BAD_TRUST', 'SOURCE_TRUST_MISMATCH']);
});

test('every sourceKind x slot pair follows the table', () => {
  for (const sourceKind of BUNDLE_SOURCE_KINDS) {
    const rules = BUNDLE_SOURCE_RULES[sourceKind];
    for (const slot of BUNDLE_SLOTS) {
      const isDerived = rules.provenance[0] === 'computed';
      const trust = rules.trust.includes('extracted_unverified') ? 'extracted_unverified' : rules.trust[0];
      const value = sourceKind === 'code_verdict' ? { kind: 'verdict', v: 'depends' } : { kind: 'bool', v: true };
      const base = input({ slot: 'household', trust });
      const provenance = isDerived ? { computedFrom: [base.id], rule: 'decide:synthetic' }
        : PROVENANCE[sourceKind !== 'irdai_rule' && rules.provenance.includes('page') ? 'page' : 'source'];
      const target = item({
        id: `eb:${slot}:2`, slot, sourceKind, trust, value, provenance, holdingId: sourceKind === 'irdai_rule' ? null : 'h1',
      });
      const items = isDerived ? [base, target] : [target];
      if (rules.slots.includes(slot)) assertOk(bundleOf(items), `${sourceKind} ${slot}`);
      else assertErrors(bundleOf(items), ['SOURCE_SLOT_MISMATCH'], `${sourceKind} ${slot}`);
    }
  }
  assertErrors(bundleOf([item({ sourceKind: 'guess' })]), ['BAD_SOURCE_KIND']);
});

test('every value kind and term status is accepted and bad values are rejected', () => {
  const term = (kind, n, unit, per = null) => ({ kind, n, unit, per });
  const values = [
    term('amount', 500000, 'paise', 'year'), term('percent_of_si', 100, 'basis_points'), term('percent_of_claim', 1000, 'basis_points'),
    term('days', 30, 'days'), term('months', 36, 'months'), term('count', 2, 'count'), term('percent', 1_000_000, 'basis_points'),
    term('hours', 0, 'hours'), { kind: 'date', iso: '2024-02-29' }, { kind: 'date_range', startIso: '2025-01-01', endIso: '2025-01-01' },
    { kind: 'bool', v: false }, { kind: 'name', text: 'Synthetic Plan' }, { kind: 'text', text: '😀'.repeat(600) },
  ];
  for (const value of values) assertOk(bundleOf([item({ value })]), value.kind);
  const bad = [
    term('percent', 1_000_001, 'basis_points'), term('hours', -1, 'hours'), { kind: 'date', iso: '2025-02-30' },
    { kind: 'date', iso: '2025-13-01' }, { kind: 'date_range', startIso: '2025-02-01', endIso: '2025-01-01' }, { kind: 'bool', v: 'yes' },
    { kind: 'text', text: 'x'.repeat(601) }, { kind: 'text', text: '' }, { kind: 'enum', n: 1, unit: 'enum', per: null },
    term('none', null, 'none'), { kind: 'verdict', v: 'covered' }, { kind: 'bool', v: true, extra: 1 }, null,
  ];
  for (const value of bad) assertErrors(bundleOf([item({ value })]), ['BAD_VALUE'], JSON.stringify(value));
  for (const status of TERM_STATUS) {
    assertOk(bundleOf([item({ slot: 'policy_terms', sourceKind: 'term_read', status, value: term('none', null, 'none') })]), status);
  }
  assertErrors(bundleOf([item({ slot: 'policy_terms', sourceKind: 'term_read', status: 'maybe' })]), ['BAD_ITEM_STATUS']);
  assertErrors(bundleOf([item({ status: 'covered' })]), ['BAD_ITEM_STATUS']);
});

test('each shape rule has a reject row', () => {
  const rows = [
    [{ id: 'eb:schedule_facts:01' }, ['BAD_ITEM_ID']],
    [{ id: 'eb:household:1' }, ['BAD_ITEM_ID']],
    [{ holdingId: 'h2' }, ['BAD_ITEM_HOLDING']],
    [{ holdingId: null }, ['SOURCE_HOLDING_MISSING']],
    [{ memberId: 'm2' }, ['BAD_ITEM_MEMBER']],
    [{ scopeKey: 'a:b' }, ['BAD_SCOPE_KEY']],
    [{ conditions: [''] }, ['BAD_TEXT_LIST']],
    [{ exceptions: Array(21).fill('x') }, ['BAD_TEXT_LIST']],
    [{ exceptions: ['x'.repeat(301)] }, ['BAD_TEXT_LIST']],
    [{ provenance: { page: 0, quote: 'q' } }, ['BAD_PROVENANCE']],
    [{ provenance: { page: 1, quote: '   ' } }, ['BAD_PROVENANCE']],
    [{ provenance: { page: 1, quote: 'q', source: 's' } }, ['BAD_PROVENANCE']],
    [{ provenance: { source: 's', year: 1989 } }, ['BAD_PROVENANCE']],
    [{ provenance: PROVENANCE.source }, ['SOURCE_PROVENANCE_MISMATCH']],
    [{ basis: 'as_printed' }, ['BAD_BASIS']],
    [{ extra: true }, ['BAD_ITEM_SHAPE']],
  ];
  for (const [overrides, errors] of rows) {
    assertErrors(bundleOf([item(overrides)]), errors, JSON.stringify(overrides));
  }
  assertOk(bundleOf([item({ memberId: 'm1', scopeKey: 'year_1' })]));
  assertErrors(bundleOf([item(), item()]), ['BAD_ITEM_ID']);
  assertErrors(bundleOf([], { slots: { household: { status: 'ok', reason: null, items: [item({ key: 'relation' })] } } }), ['BAD_ITEM_SLOT']);
  assertErrors(bundleOf([item({ slot: 'irdai_rules', sourceKind: 'irdai_rule', trust: 'regulator_standard', provenance: PROVENANCE.source })]),
    ['SOURCE_PROVENANCE_MISMATCH']);
});

test('each bundle level rule has a reject row', () => {
  const mutate = change => { const bundle = bundleOf(); change(bundle); return bundle; };
  assertErrors(mutate(b => { b.extra = 1; }), ['BAD_BUNDLE_SHAPE']);
  assertErrors(mutate(b => { b.contract = 'v2'; }), ['BAD_CONTRACT']);
  assertErrors(mutate(b => { b.question.intent = 'Why me?'; }), ['BAD_QUESTION']);
  assertErrors(mutate(b => { b.question.factKeys = ['sum_insured', 'sum_insured']; }), ['BAD_QUESTION']);
  assertErrors(mutate(b => { b.scope.holdingIds = ['h1', 'h1']; }), ['BAD_SCOPE']);
  assertErrors(mutate(b => { delete b.slots.computed; }), ['BAD_BUNDLE_SHAPE']);
  assertErrors(mutate(b => { b.slots.computed.extra = 1; }), ['BAD_SLOT_SHAPE']);
  assertErrors(mutate(b => { b.slots.household = { status: 'empty', reason: 'uncited', items: [] }; }), ['MISSING_GAP']);
  assertErrors(mutate(b => { b.gaps = [{ slot: 'household', holdingId: null, key: null, reason: 'uncited' }]; }), ['BAD_GAP']);
  assertErrors(mutate(b => { b.gaps = [{ slot: 'household', holdingId: 'h9', key: null, reason: 'uncited' }]; }), ['BAD_GAP']);
  assertErrors(mutate(b => { b.gaps = Array(501).fill(null); }), ['LIMIT_EXCEEDED']);
  assertErrors(mutate(b => { b.slots.computed.items = Array(201).fill(null); }), ['LIMIT_EXCEEDED']);
});

test('derived items follow their inputs', () => {
  const base = input();
  assertOk(bundleOf([base, derived('computed', [base.id], 'user_confirmed')]));
  assertErrors(bundleOf([base, derived('computed', [base.id], 'reviewed')]), ['BAD_DERIVED_TRUST']);
  assertErrors(bundleOf([derived('computed', ['eb:computed:9'], 'unknown')]), ['COMPUTED_INPUT_MISSING']);
  assertErrors(bundleOf([derived('computed', ['eb:computed:1'], 'unknown')]), ['COMPUTED_INPUT_CYCLE']);
  assertErrors(bundleOf([
    derived('computed', ['eb:computed:2'], 'unknown'), derived('computed', ['eb:computed:1'], 'unknown', { id: 'eb:computed:2' }),
  ]), ['COMPUTED_INPUT_CYCLE']);
});

test('verdict rules', () => {
  const verdict = (from, trust, v, ruleName, basis = null) => derived('code_verdict', from.map(entry => entry.id), trust, {
    value: { kind: 'verdict', v }, provenance: { computedFrom: from.map(entry => entry.id), rule: ruleName }, basis,
  });
  const sure = input();
  const unverified = item();
  assertOk(bundleOf([sure, verdict([sure], 'user_confirmed', 'covered', 'decide:x')]));
  assertOk(bundleOf([unverified, verdict([unverified], 'extracted_unverified', 'depends', 'decide:x')]));
  assertOk(bundleOf([unverified, verdict([unverified], 'extracted_unverified', 'covered', 'fact_verdict:x', 'as_printed')]));
  assertOk(bundleOf([unverified, verdict([unverified], 'extracted_unverified', 'not_covered', 'clause_verdict:x', 'printed_clause')]));
  assertErrors(bundleOf([sure, verdict([sure], 'user_confirmed', 'covered', 'guess:x')]), ['BAD_VERDICT']);
  assertErrors(bundleOf([unverified, verdict([unverified], 'extracted_unverified', 'covered', 'decide:x')]), ['BAD_VERDICT']);
  assertErrors(bundleOf([sure, verdict([sure], 'user_confirmed', 'covered', 'decide:x', 'as_printed')]), ['BAD_BASIS']);
  assertErrors(bundleOf([sure, verdict([sure], 'user_confirmed', 'partly_covered', 'fact_verdict:x', 'as_printed')]), ['BAD_BASIS']);
  assertErrors(bundleOf([sure, verdict([sure], 'user_confirmed', 'covered', 'fact_verdict:x', 'printed_clause')]), ['BAD_BASIS']);
  assertErrors(bundleOf([sure, verdict([sure], 'user_confirmed', 'unknown', 'decide:x')]), ['BAD_VALUE']);
  // A regulator input hidden behind a derived item still blocks a firm verdict.
  const rule = item({ slot: 'irdai_rules', sourceKind: 'irdai_rule', holdingId: null, trust: 'regulator_standard', provenance: PROVENANCE.source });
  const middle = derived('computed', [rule.id], 'regulator_standard');
  assertErrors(bundleOf([rule, middle, verdict([middle], 'regulator_standard', 'covered', 'fact_verdict:x', 'as_printed')]), ['BAD_VERDICT']);
  assertErrors(bundleOf([sure, derived('code_verdict', [sure.id], 'user_confirmed', { value: { kind: 'bool', v: true } })]), ['BAD_VALUE']);
});

test('hostile inputs are refused without throwing', () => {
  const cyclic = bundleOf();
  cyclic.slots = cyclic;
  const cyclicItem = item();
  cyclicItem.value = cyclicItem;
  const getter = bundleOf();
  Object.defineProperty(getter, 'gaps', { enumerable: true, get() { throw new Error('boom'); } });
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  const trap = new Proxy({}, { getPrototypeOf() { throw new Error('boom'); } });
  const protoKey = JSON.parse(JSON.stringify(bundleOf()).replace('{', '{"__proto__":{},'));
  for (const hostile of [null, undefined, 1, 'x', [], cyclic, bundleOf([cyclicItem]), getter, revoked.proxy, trap, protoKey]) {
    const outcome = validateEvidenceBundle(hostile);
    assert.equal(outcome.ok, false);
    assert.ok(outcome.errors.every(code => BUNDLE_ERROR_CODES.includes(code)), outcome.errors.join());
    assert.ok(Object.isFrozen(outcome));
  }
});

test('further accept and reject rows for verdict, slot state, computed inputs and unreadable input', () => {
  const sure = input();
  const verdict = derived('code_verdict', [sure.id], 'user_confirmed', { value: { kind: 'verdict', v: 'partly_covered' } });
  assertOk(bundleOf([sure, verdict]));
  assertErrors(bundleOf([item({ slot: 'irdai_rules', sourceKind: 'irdai_rule', holdingId: null, trust: 'regulator_standard' })]),
    ['SOURCE_PROVENANCE_MISMATCH']);

  const slot = state => bundleOf([], { slots: { household: state } });
  assertErrors(slot({ status: 'ok', reason: null, items: [] }), ['BAD_SLOT_STATE']);
  const held = input({ slot: 'household' });
  assertErrors(slot({ status: 'ok', reason: 'uncited', items: [held] }), ['BAD_SLOT_STATE']);
  assertErrors(slot({ status: 'not_configured', reason: null, items: [held] }), ['BAD_SLOT_STATE']);

  const from = (computedFrom, ruleName = 'synthetic_rule') => bundleOf([
    sure, derived('computed', computedFrom, 'user_confirmed', { provenance: { computedFrom, rule: ruleName } }),
  ]);
  const many = Array.from({ length: 51 }, (_, index) => `eb:schedule_facts:${index + 1}`);
  for (const computedFrom of [[], [sure.id, sure.id], many]) assertErrors(from(computedFrom), ['BAD_PROVENANCE'], `${computedFrom.length}`);
  assertErrors(from([sure.id], 'x'.repeat(121)), ['BAD_PROVENANCE']);
  assertErrors(bundleOf([item({ provenance: { source: 's', year: 2101 }, sourceKind: 'household_record' })]), ['BAD_PROVENANCE']);

  const badMembers = bundleOf();
  badMembers.scope.memberIds = [''];
  assertErrors(badMembers, ['BAD_SCOPE']);
  const getter = bundleOf();
  Object.defineProperty(getter, 'gaps', { enumerable: true, get() { throw new Error('boom'); } });
  assertErrors(getter, ['UNREADABLE_INPUT']);
});
