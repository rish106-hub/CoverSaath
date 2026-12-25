// a8 PR-B C4/C5: the turn-level firm-lead gate (src/backend/services/member-scope.js). Pure; synthetic members and rules only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { POLICY_WIDE_NO_KINDS, gateFirmRule, otherPersonNamed, personNamed, resolvedMemberIds } from '../src/backend/services/member-scope.js';
import { resolveMembers } from '../src/features/household-reasoning/member-resolve.js';

const rule = (verdict, extra = {}) => ({ ruleResultId: `r:${verdict}`, verdict, values: [], inputs: [], ...extra });
const lost = { memberScopeLost: true, holdingCount: 1 };

test('the policy-wide kinds are the closed list read from code; everything else is member-dependent', () => {
  assert.deepEqual([...POLICY_WIDE_NO_KINDS].sort(), ['buy_back', 'exception', 'exclusion', 'professional', 'schedule_row']);
});

test('lost member scope: a policy-wide printed No stays firm on one holding', () => {
  for (const kind of POLICY_WIDE_NO_KINDS) {
    const clauseRule = rule('not_covered');
    assert.equal(gateFirmRule(clauseRule, { ...lost, clauseRule, clauseKind: kind }), clauseRule, kind);
  }
});

test('lost member scope: every member-dependent, unknown or missing basis No becomes Depends', () => {
  // room_actuals (sum insured), voluntary_copay_none (age co-pay), fact_verdict, spec wait, PED turn rule, an unknown kind, no kind.
  for (const kind of ['room_actuals', 'voluntary_copay_none', 'benefit', 'exception_hit', 'not_a_kind', null, undefined]) {
    const clauseRule = rule('not_covered', { limit: 'none' });
    const out = gateFirmRule(clauseRule, { ...lost, clauseRule, clauseKind: kind });
    assert.equal(out.verdict, 'depends', String(kind));
    assert.equal('limit' in out, false, String(kind));
  }
  for (const other of [rule('not_covered', { ruleResultId: 'fact_verdict:f1' }), rule('not_covered', { ruleResultId: 'fact_verdict:spec_wait:f2' }), rule('not_covered', { ruleResultId: 'ped_context:turn' })]) {
    // Not the printed-clause rule of the turn, so its kind is unknown: member-dependent.
    assert.equal(gateFirmRule(other, { ...lost, clauseRule: rule('not_covered'), clauseKind: 'exclusion' }).verdict, 'depends', other.ruleResultId);
  }
});

test('lost member scope: every firm Yes becomes Depends, a policy-wide kind included', () => {
  const clauseRule = rule('covered', { limit: 'applies' });
  for (const kind of ['benefit', 'exception_hit', 'professional', 'exclusion']) assert.equal(gateFirmRule(clauseRule, { ...lost, clauseRule, clauseKind: kind }).verdict, 'depends', kind);
});

test('two holdings in scope: a policy-wide No carries no holding of its own, so it becomes Depends', () => {
  const clauseRule = rule('not_covered');
  assert.equal(gateFirmRule(clauseRule, { memberScopeLost: true, clauseRule, clauseKind: 'exclusion', holdingCount: 2 }).verdict, 'depends');
});

test('a negated ask cancels every firm verdict, a policy-wide No included; no gate leaves the rule as it is', () => {
  const clauseRule = rule('not_covered');
  assert.equal(gateFirmRule(clauseRule, { askNegated: true, clauseRule, clauseKind: 'exclusion', holdingCount: 1 }).verdict, 'depends');
  assert.equal(gateFirmRule(rule('covered'), { askNegated: true }).verdict, 'depends');
  const keep = rule('covered');
  assert.equal(gateFirmRule(keep, { clauseRule: keep, clauseKind: 'benefit', holdingCount: 1 }), keep);
  const depends = rule('depends');
  assert.equal(gateFirmRule(depends, { askNegated: true, memberScopeLost: true }), depends);
});

test('person words: the resolver words, the form lists and words the resolver does not know; a pure address word stays self', () => {
  const members = [{ id: 's', relation: 'son', names: ['Kian'] }, { id: 'd', relation: 'daughter', names: ['Myra'] }];
  const ids = question => resolvedMemberIds(question, resolveMembers(question, members));
  assert.deepEqual(ids('Is day care covered for my son and daughter?'), ['s', 'd']);
  assert.deepEqual(ids('Is day care covered for Kian?'), ['s']);
  for (const question of ['Is day care covered for my wife?', 'Is it covered for my son and my spouse?', 'Is it covered for my son and my friend?', 'Kids ka day care covered hai?',
    'Is day care covered for my parents?', 'Can I add my wife for maternity?']) {
    assert.equal(ids(question), null, question);
    assert.equal(personNamed(question, resolveMembers(question, members)), true, question);
  }
  for (const question of ['Is day care covered?', 'beta, is day care covered?', 'bhai, maternity covered hai?', 'Is day care covered for me?']) {
    assert.equal(personNamed(question, resolveMembers(question, members)), false, question);
  }
  assert.equal(otherPersonNamed('Is it covered for my nani?'), true);
  assert.equal(otherPersonNamed('Is day care covered for didi?'), true);
  // "child birth" names a treatment, not a person; "my child" is a person.
  assert.equal(otherPersonNamed('Is child birth covered?'), false);
  assert.equal(otherPersonNamed('Is my child covered?'), true);
});

test('ended policy (#844): a firm Yes becomes Depends and loses its limit tag; a No and a Depends stay', () => {
  const ended = { policyEnded: true };
  assert.deepEqual(gateFirmRule({ ...rule('covered'), limit: 'applies' }, ended), { ...rule('covered'), verdict: 'depends' });
  for (const verdict of ['not_covered', 'depends']) {
    const held = rule(verdict);
    assert.equal(gateFirmRule(held, ended), held, verdict);
  }
  const yes = rule('covered');
  assert.equal(gateFirmRule(yes, { policyEnded: false }), yes);
  // With the member scope lost as well, the existing No rule still decides.
  assert.equal(gateFirmRule(rule('not_covered'), { ...ended, memberScopeLost: true }).verdict, 'depends');
});
