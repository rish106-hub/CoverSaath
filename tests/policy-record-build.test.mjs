import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPolicyRecord, POLICY_RECORD_VERSION } from '../src/features/policy-record/build-record.js';
import { isRecordScope, policyRecordEnabled } from '../src/features/policy-record/record-scope.js';

// Pure policy record builder and scope allow-list (TPR S2, W4 rows R1-R20 and K4). No database. Synthetic values only.

const holding = Object.freeze({ id: 'hold-1', policyId: 'pol-1', documentId: 'doc-1' });
const row = (id, factKey, scopeKey, value, { tier = 'own_pdf', status = 'extracted_unverified', alternatives = [], captureMethod = null, resolvesFactIds = [] } = {}) =>
  ({ id, factKey, scopeKey, tier, status, value, alternatives, captureMethod, resolvesFactIds });
const build = (memoryFacts, extra = {}) => buildPolicyRecord({ holding, memoryFacts, ...extra });
const deepFrozen = value => {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(deepFrozen);
};

const TERM_VALUE = { amountMinor: 2500000 };
const TERM_CITATION = { page: 3, quote: 'Synthetic quote' };

const workedMembers = () => [{
  id: 'hm-1', holdingId: 'hold-1', source: 'read', documentId: 'doc-1', rowKey: 'rk-1', printedName: 'SYN PERSON A', relationPrinted: 'self',
  listedConditions: { ids: ['cond_a'], raw: ['Cond A'] }, insuredSince: '2021-04-01', ageBand: '31-45', page: 2, blockIndex: 3, memberId: 'mem-1',
  relationToOwner: 'self', state: 'confirmed', revision: 1,
}];
const workedTerms = () => ({
  fssVersionId: 'fss-v-1', catalogueVersion: 'policy-terms/v1', truncated: false, hidden: { count: 0 },
  terms: [{ termKey: 'sublimit.ophthalmic', source: 'read', trust: 'extracted_unverified', plainAnswer: false, status: 'covered_with_limit', value: TERM_VALUE,
    conditions: [], exceptions: [], scopeNote: null, citation: TERM_CITATION, reviewed: null, reads: [{ id: 'r-1' }] }],
});
const workedFacts = () => [
  row('hmf-01', 'sum_insured', '', { amountMinor: 50000000 }),
  row('hmf-02', 'sub_limit', 'cataract', { amountMinor: 4000000 }),
  row('hmf-03', 'waiting_specific', 'hernia', { days: 730 }),
  row('hmf-04', 'ncb_tier', 'year_2', { bp: 1000 }),
  row('hmf-05', 'member_age', 'member_1', { n: 41 }),
  row('hmf-06', 'sub_limit', 'cardiac', null, { status: 'conflicting', alternatives: [{ amountMinor: 10000000 }, { amountMinor: 15000000 }] }),
  row('hmf-07', 'si_basis', '', { value: 'floater' }),
  row('hmf-08', 'plan_variant', '', { text: ' Gold ' }),
  row('hmf-09', 'addons_opted', '', { text: 'room_upgrade,maternity_cover' }),
  row('hmf-10', 'addons_section_read', '', { value: true }),
  row('hmf-11', 'claim_priority', 'claim', { value: 'cashless' }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
];
const entry = (factKey, scopeKey, family, termKey, factClass, valueType, unit, status, value, sourceTier, sourceIds, extra = {}) => ({
  factKey, scopeKey, family, termKey, factClass, valueType, unit, status, value, sourceTier, sourceIds, alternatives: [], checkWithInsurer: false, ...extra, citation: null,
});

test('R1: the worked example builds exactly, with no member_age entry', () => {
  const record = build(workedFacts(), { members: workedMembers(), productTerms: workedTerms() });
  assert.equal(record.recordVersion, POLICY_RECORD_VERSION);
  assert.deepEqual(record, {
    recordVersion: 'policy-record/v1', holdingId: 'hold-1', policyId: 'pol-1', documentId: 'doc-1', complete: true,
    schedule: [
      entry('addons_opted', '', 'holding', null, 'personal_value', 'text', 'none', 'extracted_unverified', { text: 'room_upgrade,maternity_cover' }, 'own_pdf', ['hmf-09']),
      entry('addons_section_read', '', 'holding', null, 'personal_value', 'bool', 'none', 'extracted_unverified', { value: true }, 'own_pdf', ['hmf-10']),
      entry('ncb_tier', 'year_2', 'cover.bonus', 'cover.bonus', 'product_term', 'percent', 'basis_points', 'extracted_unverified', { bp: 1000 }, 'own_pdf', ['hmf-04'], { checkWithInsurer: true }),
      entry('plan_variant', '', 'holding', null, 'personal_value', 'text', 'none', 'extracted_unverified', { text: ' Gold ' }, 'own_pdf', ['hmf-08']),
      entry('si_basis', '', 'holding', null, 'personal_value', 'enum', 'none', 'extracted_unverified', { value: 'floater' }, 'own_pdf', ['hmf-07']),
      entry('sub_limit', 'cardiac', 'sublimit', 'sublimit.cardiac', 'product_term', 'money', 'paise', 'conflicting', null, null, ['hmf-06'],
        { alternatives: [{ amountMinor: 10000000 }, { amountMinor: 15000000 }], checkWithInsurer: true }),
      entry('sub_limit', 'cataract', 'sublimit', 'sublimit.ophthalmic', 'product_term', 'money', 'paise', 'extracted_unverified', { amountMinor: 4000000 }, 'own_pdf', ['hmf-02'],
        { checkWithInsurer: true }),
      entry('sum_insured', '', 'holding', null, 'personal_value', 'money', 'paise', 'extracted_unverified', { amountMinor: 50000000 }, 'own_pdf', ['hmf-01']),
      entry('waiting_specific', 'hernia', 'wait.specific', 'wait.specific.hernia', 'product_term', 'duration', 'days', 'extracted_unverified', { days: 730 }, 'own_pdf', ['hmf-03'],
        { checkWithInsurer: true }),
    ],
    holdingFacts: {
      planVariant: { status: 'extracted_unverified', value: 'Gold' },
      siBasis: { status: 'extracted_unverified', value: 'floater' },
      addOnsSectionRead: { status: 'extracted_unverified', value: true },
      addOnsOpted: { status: 'extracted_unverified', value: ['maternity_cover', 'room_upgrade'] },
    },
    members: [{ id: 'hm-1', memberId: 'mem-1', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self',
      insuredSince: '2021-04-01', ageBand: '31-45', listedConditionIds: ['cond_a'], page: 2 }],
    product: { linked: true, fssVersionId: 'fss-v-1', catalogueVersion: 'policy-terms/v1', truncated: false, standardClauses: [],
      terms: [{ termKey: 'sublimit.ophthalmic', source: 'read', trust: 'extracted_unverified', plainAnswer: false, status: 'covered_with_limit',
        value: TERM_VALUE, conditions: [], exceptions: [], scopeNote: null, citation: TERM_CITATION }] },
    counts: { slots: 9, malformedRows: 0, unknownKeySkipped: 0, declarationSkipped: 1, scopesDropped: 1, duplicateRows: 0, unknownStatusSkipped: 0, invalidHoldingValues: 0, unknownTermSkipped: 0, malformedMembers: 0, foreignHoldingSkipped: 0, memberScopedSkipped: 0 },
  });
  assert.equal(record.schedule.some(item => item.factKey === 'member_age'), false);
});

test('R2: building twice gives equal output and leaves the caller input unchanged and unfrozen', () => {
  const facts = workedFacts();
  const members = workedMembers();
  const productTerms = workedTerms();
  const before = structuredClone({ facts, members, productTerms });
  const first = buildPolicyRecord({ holding: { ...holding }, memoryFacts: facts, members, productTerms });
  const second = buildPolicyRecord({ holding: { ...holding }, memoryFacts: facts, members, productTerms });
  assert.deepEqual(first, second);
  assert.deepEqual({ facts, members, productTerms }, before);
  for (const item of [facts, members, productTerms, facts[5], facts[5].alternatives, facts[5].alternatives[0], productTerms.terms[0].value, productTerms.terms[0].citation]) {
    assert.equal(Object.isFrozen(item), false);
  }
  // The output shares no object with the input.
  assert.notEqual(first.schedule.find(item => item.factKey === 'sum_insured').value, facts[0].value);
  assert.notEqual(first.product.terms[0].value, productTerms.terms[0].value);
});

test('R3: every object and array of the output is frozen', () => {
  const record = build(workedFacts(), { members: workedMembers(), productTerms: workedTerms() });
  assert.equal(deepFrozen(record), true);
  assert.throws(() => { 'use strict'; record.complete = false; }, TypeError);
  assert.throws(() => { 'use strict'; record.schedule[0].value.text = 'x'; }, TypeError);
  assert.throws(() => { 'use strict'; record.schedule.push({}); }, TypeError);
  assert.throws(() => { 'use strict'; record.counts.slots = 0; }, TypeError);
});

test('R4: declaration-family keys are never in the schedule', () => {
  const record = build([
    row('d-1', 'claim_priority', 'claim', { value: 'cashless' }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
    row('d-2', 'listed_condition_disputed', 'listed', { value: true }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
    row('d-3', 'declared_ped', 'conditions', { text: 'synthetic' }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
  ]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.declarationSkipped, 3);
  assert.equal(record.counts.scopesDropped, 0);
});

test('R5: an unknown fact key is skipped and counted', () => {
  const record = build([row('x-1', 'not_a_key', '', { text: 'x' })]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.unknownKeySkipped, 1);
});

test('R6: a row with no scope field or an unknown source is malformed', () => {
  const noScope = row('m-1', 'sum_insured', '', { amountMinor: 1 });
  delete noScope.scopeKey;
  const record = build([noScope, row('m-2', 'sum_insured', '', { amountMinor: 1 }, { tier: 'other' })]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.malformedRows, 2);
});

test('R7: two own rows of one slot keep the smallest id', () => {
  const record = build([row('hmf-b', 'sum_insured', '', { amountMinor: 200 }), row('hmf-a', 'sum_insured', '', { amountMinor: 100 })]);
  assert.equal(record.schedule.length, 1);
  assert.deepEqual(record.schedule[0].sourceIds, ['hmf-a']);
  assert.deepEqual(record.schedule[0].value, { amountMinor: 100 });
  assert.equal(record.counts.duplicateRows, 1);
});

test('R8: a slot that resolves to unknown is left out and counted', () => {
  const record = build([row('u-1', 'copay_percent', '', null, { status: 'unknown' })]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.unknownStatusSkipped, 1);
});

test('R9: an si_basis outside the closed list reads as unknown value, schedule keeps the stored value', () => {
  const record = build([row('s-1', 'si_basis', '', { value: 'family' })]);
  assert.deepEqual(record.holdingFacts.siBasis, { status: 'extracted_unverified', value: null });
  assert.equal(record.counts.invalidHoldingValues, 1);
  assert.deepEqual(record.schedule[0].value, { value: 'family' });
});

test('R10: plan_variant is trimmed text of 1 to 60 printable characters', () => {
  for (const text of ['   ', 'x'.repeat(61), 'Gold\u0007']) {
    const record = build([row('p-1', 'plan_variant', '', { text })]);
    assert.equal(record.holdingFacts.planVariant.value, null, JSON.stringify(text));
    assert.equal(record.counts.invalidHoldingValues, 1);
  }
  const ok = build([row('p-1', 'plan_variant', '', { text: '  Silver Plus ' })]);
  assert.equal(ok.holdingFacts.planVariant.value, 'Silver Plus');
  assert.equal(ok.counts.invalidHoldingValues, 0);
  assert.equal(build([row('p-1', 'plan_variant', '', { text: 'x'.repeat(60) })]).holdingFacts.planVariant.value, 'x'.repeat(60));
});

test('R11: addons_opted reads none as empty, sorts and dedupes, and refuses a bad part', () => {
  const read = text => build([row('a-1', 'addons_opted', '', { text })]);
  assert.deepEqual(read('none').holdingFacts.addOnsOpted.value, []);
  assert.deepEqual(read('b_cover,a_cover,a_cover').holdingFacts.addOnsOpted.value, ['a_cover', 'b_cover']);
  for (const bad of ['a_cover,,b_cover', 'A_cover', 'room upgrade']) {
    const record = read(bad);
    assert.equal(record.holdingFacts.addOnsOpted.value, null, bad);
    assert.equal(record.counts.invalidHoldingValues, 1, bad);
  }
  assert.equal(read('none').counts.invalidHoldingValues, 0);
});

test('R12: an own reading and a differing typed declaration make addons_section_read conflicting', () => {
  const record = build([
    row('r-1', 'addons_section_read', '', { value: true }),
    row('r-2', 'addons_section_read', '', { value: false }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
  ]);
  assert.deepEqual(record.holdingFacts.addOnsSectionRead, { status: 'conflicting', value: null });
});

test('R13: with no holding facts every holdingFacts field is unknown', () => {
  const record = build([]);
  assert.deepEqual(record.holdingFacts, {
    planVariant: { status: 'unknown', value: null }, siBasis: { status: 'unknown', value: null },
    addOnsSectionRead: { status: 'unknown', value: null }, addOnsOpted: { status: 'unknown', value: null },
  });
});

test('R14: product is unlinked without terms and incomplete when truncated', () => {
  const none = build([]);
  assert.deepEqual(none.product, { linked: false, fssVersionId: null, catalogueVersion: null, truncated: false, terms: [] });
  assert.equal(none.complete, true);
  const truncated = build([], { productTerms: { fssVersionId: 'fss-v-1', catalogueVersion: 'policy-terms/v1', truncated: true, terms: [workedTerms().terms[0], workedTerms().terms[0]] } });
  assert.equal(truncated.product.linked, true);
  assert.equal(truncated.product.truncated, true);
  assert.deepEqual(truncated.product.terms, []);
  assert.equal(truncated.complete, false);
});

test('R15: unknown term keys are skipped and kept terms are sorted with trust and status as given', () => {
  const term = (termKey, trust, status) => ({ termKey, source: 'read', trust, plainAnswer: false, status, value: null, conditions: [], exceptions: [], scopeNote: null, citation: null });
  const record = build([], { productTerms: { fssVersionId: 'fss-v-1', catalogueVersion: 'policy-terms/v1', truncated: false, terms: [
    term('cover.maternity', 'extracted_unverified', 'covered'), term('bogus.key', 'extracted_unverified', 'covered'), term('admin.grace', 'reviewed_reference', 'covered'),
  ] } });
  assert.deepEqual(record.product.terms.map(item => item.termKey), ['admin.grace', 'cover.maternity']);
  assert.equal(record.counts.unknownTermSkipped, 1);
  assert.equal(record.product.terms[0].trust, 'reviewed_reference');
  assert.equal(record.product.terms[1].trust, 'extracted_unverified');
});

test('R16: members carry only the closed field list and never a printed name or raw condition text', () => {
  const [member] = workedMembers();
  const record = build([], { members: [member, { printedName: 'NO ID' }] });
  assert.equal(record.members.length, 1);
  assert.deepEqual(Object.keys(record.members[0]).sort(), ['ageBand', 'id', 'insuredSince', 'listedConditionIds', 'memberId', 'page', 'relationPrinted', 'relationToOwner', 'source', 'state']);
  const text = JSON.stringify(record);
  assert.equal(text.includes('SYN PERSON A'), false);
  assert.equal(text.includes('Cond A'), false);
  const bare = build([], { members: [{ id: 'hm-2' }] });
  assert.deepEqual(bare.members[0], { id: 'hm-2', memberId: null, state: null, source: null, relationPrinted: null, relationToOwner: null, insuredSince: null, ageBand: null, listedConditionIds: null, page: null });
});

test('R17: an invalid input throws POLICY_RECORD_INPUT_INVALID', () => {
  assert.throws(() => buildPolicyRecord({ holding: { policyId: 'pol-1' }, memoryFacts: [] }), { code: 'POLICY_RECORD_INPUT_INVALID' });
  assert.throws(() => buildPolicyRecord({ holding, memoryFacts: 'nope' }), { code: 'POLICY_RECORD_INPUT_INVALID' });
  assert.throws(() => buildPolicyRecord(), { code: 'POLICY_RECORD_INPUT_INVALID' });
});

test('R18: scoped term mapping', () => {
  const record = build([
    row('t-1', 'sub_limit', 'knee_replacement', { amountMinor: 1 }), row('t-2', 'waiting_specific', '', { days: 30 }), row('t-3', 'clause_exclusion', 'excl08', { value: true }),
    row('t-4', 'clause_exclusion', 'excl02', { value: true }), row('t-5', 'ncb_tier', 'year_2', { bp: 500 }),
  ]);
  const byId = id => record.schedule.find(item => item.sourceIds[0] === id);
  assert.equal(byId('t-1').termKey, 'sublimit.joint_replacement');
  assert.equal(byId('t-2').termKey, 'wait.specific');
  assert.equal(byId('t-3').termKey, 'excl.08');
  assert.equal(byId('t-5').termKey, 'cover.bonus');
  // excl02 is not an allowed scope, so it never reaches the schedule.
  assert.equal(byId('t-4'), undefined);
  assert.equal(record.counts.scopesDropped, 1);
});

test('R19: own and insurer readings of one product term', () => {
  const agree = build([
    row('o-1', 'copay_percent', '', { bp: 1000 }),
    row('i-1', 'copay_percent', '', { bp: 1000 }, { tier: 'ida_wording', status: 'reviewed_reference' }),
  ]);
  assert.equal(agree.schedule[0].status, 'reviewed_reference');
  assert.equal(agree.schedule[0].sourceTier, 'ida_wording');
  assert.equal(agree.schedule[0].checkWithInsurer, false);
  const differ = build([
    row('o-1', 'copay_percent', '', null, { status: 'conflicting', alternatives: [{ bp: 1000 }] }),
    row('i-1', 'copay_percent', '', null, { tier: 'ida_wording', status: 'conflicting', alternatives: [{ bp: 2000 }] }),
  ]);
  assert.equal(differ.schedule[0].status, 'conflicting');
  assert.deepEqual(differ.schedule[0].alternatives, [{ bp: 1000 }, { bp: 2000 }]);
  assert.equal(differ.schedule[0].checkWithInsurer, true);
});

test('R20: member_age readings never enter the record at any scope', () => {
  const record = build([
    row('a-1', 'member_age', 'member_1', { n: 41 }), row('a-2', 'member_age', 'member_2', { n: 38 }),
    row('a-3', 'member_age', 'member_2', { n: 39 }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' }),
  ]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.scopesDropped, 3);
  assert.equal(record.counts.declarationSkipped, 0);
});

test('R21: no caller-owned object is frozen, whatever type a pass-through field holds', () => {
  const input = {
    holding: { id: 'hold-1', policyId: { p: 1 }, documentId: { d: 1 } },
    memoryFacts: [],
    members: [{ id: 'hm-1', ageBand: { band: '36-45' }, insuredSince: { iso: '2020-01-01' }, page: { n: 1 }, listedConditions: { ids: ['c'] } }],
    productTerms: { fssVersionId: { v: 1 }, catalogueVersion: { c: 1 }, truncated: false, terms: [] },
  };
  const first = buildPolicyRecord(input);
  const second = buildPolicyRecord(input);
  const objects = [input.holding, input.holding.policyId, input.holding.documentId, input.memoryFacts, input.members, input.members[0], input.members[0].ageBand,
    input.members[0].insuredSince, input.members[0].page, input.members[0].listedConditions.ids, input.productTerms, input.productTerms.fssVersionId, input.productTerms.catalogueVersion, input.productTerms.terms];
  for (const object of objects) assert.equal(Object.isFrozen(object), false);
  assert.deepEqual(first, second);
  assert.deepEqual(first.members[0].ageBand, { band: '36-45' });
});

test('R22: a member without a non-empty string id is skipped and counted', () => {
  const record = build([], { members: [{ id: 'hm-1' }, { id: 7 }] });
  assert.equal(record.members.length, 1);
  assert.equal(record.counts.malformedMembers, 1);
  assert.equal(build([], { members: [{ id: '' }] }).counts.malformedMembers, 1);
  assert.equal(build([]).counts.malformedMembers, 0);
});

test('M10: the build makes no network call', () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls += 1; throw new Error('network is not allowed'); };
  try { build(workedFacts(), { members: workedMembers(), productTerms: workedTerms() }); } finally { globalThis.fetch = original; }
  assert.equal(calls, 0);
});

test('K4: the scope allow-list accepts every closed scope and refuses everything else', () => {
  const accept = (factKey, scopes) => { for (const scope of scopes) assert.equal(isRecordScope(factKey, scope), true, `${factKey}/${scope}`); };
  const refuse = (factKey, scopes) => { for (const scope of scopes) assert.equal(isRecordScope(factKey, scope), false, `${factKey}/${scope}`); };
  accept('sub_limit', ['cardiac', 'joint_replacement', 'orthopaedic', 'cancer', 'renal', 'ophthalmic', 'digestive', 'neurology', 'heart_attack', 'heart', 'bypass',
    'angioplasty', 'stent', 'knee_replacement', 'hip_replacement', 'fracture', 'ligament', 'chemotherapy', 'chemo', 'dialysis', 'cataract', 'gallbladder', 'hernia',
    'appendix', 'stroke']);
  refuse('sub_limit', ['xyz_procedure', 'ravi', 'diabetes']);
  accept('waiting_specific', ['specific_diseases', 'cataract', 'hernia', 'joint_replacement', 'hysterectomy', 'piles', 'tonsil', 'knee_replacement', 'hip_replacement']);
  refuse('waiting_specific', ['diabetes', 'asthma']);
  accept('clause_exclusion', [...Array.from({ length: 15 }, (_, index) => `excl${String(index + 4).padStart(2, '0')}`), 'war', 'nuclear', 'self_inflicted', 'dental', 'congenital', 'consumables']);
  refuse('clause_exclusion', ['excl01', 'excl02', 'excl03', 'excl19', 'cosmetic']);
  accept('member_age', ['']);
  refuse('member_age', ['member_1', 'member_2', 'member_50', 'member_0', 'member_77', 'member_a', 'ravi']);
  accept('ncb_tier', ['', ...Array.from({ length: 50 }, (_, index) => `year_${index + 1}`)]);
  refuse('ncb_tier', ['year_0', 'year_x', 'year_51', 'year_01']);
  accept('sum_insured', ['']);
  refuse('sum_insured', ['foo']);
  assert.equal(isRecordScope(undefined, ''), true);
  assert.equal(isRecordScope(7, 'x'), false);
  assert.equal(isRecordScope('sub_limit', null), false);
});

test('the record flag is on only for the exact string true', () => {
  assert.equal(policyRecordEnabled({ POLICY_RECORD_ENABLED: 'true' }), true);
  for (const value of [undefined, 'false', 'TRUE', '1', ' true', 'true ', true]) assert.equal(policyRecordEnabled({ POLICY_RECORD_ENABLED: value }), false, String(value));
  assert.equal(policyRecordEnabled(undefined), false);
});

test('R21: a row or member of another holding is skipped and counted', () => {
  const facts = [
    { ...row('h-1', 'sum_insured', '', { amountMinor: 100 }), holdingId: 'hold-2' },
    { ...row('h-2', 'sum_insured', '', { amountMinor: 200 }), holdingId: null },
    { ...row('h-3', 'sum_insured', '', { amountMinor: 300 }), holdingId: 'hold-1' },
  ];
  const record = build(facts, { members: [{ id: 'hm-2', holdingId: 'hold-2', memberId: 'mem-2', state: 'confirmed' }, { id: 'hm-3', memberId: 'mem-3', state: 'confirmed' }] });
  assert.deepEqual(record.schedule.map(item => item.sourceIds), [['h-3']]);
  assert.deepEqual(record.members.map(item => item.id), ['hm-3']);
  assert.equal(record.counts.foreignHoldingSkipped, 3);
});

test('R22: a member-scoped reading never reads as the policy value', () => {
  const record = build([{ ...row('m-1', 'sum_insured', '', { amountMinor: 100 }), memberId: 'mem-1' }]);
  assert.deepEqual(record.schedule, []);
  assert.equal(record.counts.memberScopedSkipped, 1);
});

test('R23: a citation is attached only when the own reading is the value shown', () => {
  const place = { documentId: 'doc-1', page: 4, quote: 'Synthetic quote' };
  const cited = (value, options = {}, extra = { place }) => ({ ...row('c-1', 'sum_insured', '', value, options), ...extra });
  const citationOf = facts => build(facts).schedule[0].citation;
  assert.deepEqual(citationOf([cited({ amountMinor: 1 })]), place);
  assert.deepEqual(citationOf([cited({ amountMinor: 1 }, {}, { place: { page: 4 } })]), { page: 4, quote: null, documentId: null });
  for (const page of [0, 1.5, null]) assert.equal(citationOf([cited({ amountMinor: 1 }, {}, { place: { ...place, page } })]), null, String(page));
  assert.equal(citationOf([cited({ amountMinor: 1 }, {}, {})]), null);
  assert.equal(citationOf([cited(null, { status: 'conflicting', alternatives: [{ amountMinor: 1 }, { amountMinor: 2 }] })]), null);
  const overridden = build([cited({ amountMinor: 1 }), row('c-2', 'sum_insured', '', { amountMinor: 2 }, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'typed' })]);
  assert.equal(overridden.schedule[0].citation, null);
});
