// Positive and negative tests for the four consistency reasons (a-d) of the Household Cover Memory (ADR 0041). Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { findInconsistencies } from '../src/features/household-memory/index.js';

const holding = (id, createdAt, overrides = {}) => ({
  id, createdAt, unreadable: false, conflicts: [], declarations: [],
  members: [{ memberId: 'm1', relationship: 'self', memberKind: 'policyholder', statedAge: 38 }],
  ...overrides,
});
const members = [{ id: 'm1', relationship: 'self' }];
const reasonsOf = findings => findings.map(finding => finding.reason);

test('a: open own_vs_declaration conflict is reported, other conflict reasons are not', () => {
  const positive = findInconsistencies({ holdings: [holding('h1', '1', { conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'own_vs_declaration', memberId: 'm1' }] })], members });
  assert.deepEqual(reasonsOf(positive), ['own_vs_declaration']);
  assert.equal(positive[0].policy, 'Policy A');
  const negative = findInconsistencies({ holdings: [holding('h1', '1', { conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'two_pages' }] })], members });
  assert.deepEqual(negative, []);
  const resolved = findInconsistencies({ holdings: [holding('h1', '1', { conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'own_vs_declaration', status: 'resolved' }] })], members });
  assert.deepEqual(resolved, []);
});

test('b: a health-note condition missing from the policy declarations is reported; a declared one is not', () => {
  const base = holding('h1', '1');
  const positive = findInconsistencies({ holdings: [base], members, healthConditions: [{ memberId: 'm1', condition: 'asthma' }] });
  assert.deepEqual(reasonsOf(positive), ['condition_not_declared']);
  assert.match(positive[0].text, /asthma .*is in your health notes but not in Policy A's declared conditions\. Add it to the declaration or remove it from your notes\.$/);
  const negative = findInconsistencies({ holdings: [holding('h1', '1', { declarations: [{ id: 'd1', memberId: 'm1', condition: 'asthma' }] })], members, healthConditions: [{ memberId: 'm1', condition: 'asthma' }] });
  assert.deepEqual(negative, []);
  const notOnPolicy = findInconsistencies({ holdings: [base], members: [...members, { id: 'm9', relationship: 'father' }], healthConditions: [{ memberId: 'm9', condition: 'asthma' }] });
  assert.ok(!reasonsOf(notOnPolicy).includes('condition_not_declared'));
});

test('b: matches the condition enum only and ignores a declaration note', () => {
  const noteMentions = holding('h1', '1', { declarations: [{ id: 'd1', memberId: 'm1', condition: 'hypertension', note: 'also has asthma' }] });
  const findings = findInconsistencies({ holdings: [noteMentions], members, healthConditions: [{ memberId: 'm1', condition: 'asthma' }] });
  assert.deepEqual(reasonsOf(findings), ['condition_not_declared']);
});

test('c: a member on no policy is reported; a member on any policy is not', () => {
  const both = [...members, { id: 'm2', relationship: 'spouse' }];
  const positive = findInconsistencies({ holdings: [holding('h1', '1')], members: both });
  assert.deepEqual(reasonsOf(positive), ['member_not_on_policy']);
  assert.equal(positive[0].memberId, 'm2');
  const negative = findInconsistencies({ holdings: [holding('h1', '1'), holding('h2', '2', { members: [{ memberId: 'm2', relationship: 'spouse', statedAge: 36 }] })], members: both });
  assert.deepEqual(negative, []);
});

test('c: skipped when a policy is hidden, because the member may be on it', () => {
  const both = [...members, { id: 'm2', relationship: 'spouse' }];
  const result = findInconsistencies({ holdings: [holding('h1', '1'), holding('h2', '2', { unreadable: true })], members: both });
  assert.deepEqual(result, []);
});

test('d: different stated ages for one person across policies are reported; equal ages are not', () => {
  const positive = findInconsistencies({ holdings: [holding('h1', '1'), holding('h2', '2', { members: [{ memberId: 'm1', relationship: 'self', statedAge: 41 }] })], members });
  assert.deepEqual(reasonsOf(positive), ['stated_age_differs']);
  assert.equal(positive[0].policy, 'Policy A, Policy B');
  const negative = findInconsistencies({ holdings: [holding('h1', '1'), holding('h2', '2')], members });
  assert.deepEqual(negative, []);
  const missing = findInconsistencies({ holdings: [holding('h1', '1'), holding('h2', '2', { members: [{ memberId: 'm1', relationship: 'self', statedAge: null }] })], members });
  assert.deepEqual(missing, []);
});

test('wording is neutral: ends with a concrete next step, never "check with the insurer", no ranking, no legal finding', () => {
  const findings = findInconsistencies({
    holdings: [holding('h1', '1', { conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'own_vs_declaration' }] }), holding('h2', '2', { members: [{ memberId: 'm1', relationship: 'self', statedAge: 41 }] })],
    members: [...members, { id: 'm2', relationship: 'spouse' }], healthConditions: [{ memberId: 'm1', condition: 'asthma' }],
  });
  assert.equal(new Set(reasonsOf(findings)).size, 4);
  for (const finding of findings) {
    assert.doesNotMatch(finding.text, /insurer/i);
    assert.match(finding.text, /(Choose which is right|Add it to the declaration or remove it from your notes|Add them to a policy or mark them not covered|Correct the age on the policy that has it wrong)\.$/);
    assert.doesNotMatch(finding.text, /\bbetter\b|\bbest\b|fraud|misrepresent|illegal|breach|void/i);
    assert.deepEqual(Object.keys(finding).sort(), ['memberId', 'policy', 'reason', 'text']);
  }
});

const declaredAs = (kind, condition) => holding('h1', '1', { declarations: [{ id: 'd1', memberId: 'm1', kind, condition }] });
const check = (declaring, healthCondition) => findInconsistencies({ holdings: [declaring], members, healthConditions: [{ memberId: 'm1', condition: healthCondition }] });

test('b: free-text labels match the closed enum by synonym', () => {
  assert.deepEqual(check(declaredAs('pre_existing_disease', 'diabetes_type_2'), 'diabetes'), []);
  assert.deepEqual(check(declaredAs('prior_condition', 'sugar'), 'diabetes'), []);
  assert.deepEqual(check(declaredAs('pre_existing_disease', 'high_bp'), 'hypertension'), []);
});

test('b: enum other never raises a finding; an unmatched label still does', () => {
  assert.deepEqual(check(holding('h1', '1'), 'other'), []);
  assert.deepEqual(reasonsOf(check(declaredAs('pre_existing_disease', 'knee_pain'), 'asthma')), ['condition_not_declared']);
});

test('b: a declaration of another kind never counts as a declared condition', () => {
  assert.deepEqual(reasonsOf(check(declaredAs('nominee', 'asthma'), 'asthma')), ['condition_not_declared']);
});

// T3.6c: the exact owner-facing finding texts (FOR LEGAL REVIEW). Each ends in a step the owner can take, none sends them to the insurer.
test('finding texts are pinned and give the owner a next step', () => {
  const declared = findInconsistencies({ holdings: [holding('h1', '1', { conflicts: [{ id: 'c1', key: 'sum_insured', reason: 'own_vs_declaration', memberId: 'm1' }] })], members });
  assert.equal(declared[0].text, 'Policy A: what you declared for sum insured differs from what the policy document says. Choose which is right.');
  const notDeclared = findInconsistencies({ holdings: [holding('h1', '1')], members, healthConditions: [{ memberId: 'm1', condition: 'asthma' }] });
  assert.equal(notDeclared[0].text, "asthma (self) is in your health notes but not in Policy A's declared conditions. Add it to the declaration or remove it from your notes.");
  const onNoPolicy = findInconsistencies({ holdings: [holding('h1', '1')], members: [...members, { id: 'm2', relationship: 'spouse' }] });
  assert.equal(onNoPolicy[0].text, 'Your spouse is in your household but on none of your policies. Add them to a policy or mark them not covered.');
});
