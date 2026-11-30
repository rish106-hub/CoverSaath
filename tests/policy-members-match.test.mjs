// Tests for the printed-to-household member matcher (T1.4). Pure module, so no database. Names are the invented synthetic
// family (Verma household); a wrong-person match is the worst failure, so most tests pin a "no match, ask" outcome.
import assert from 'node:assert/strict';
import test from 'node:test';
import { proposeMatches } from '../src/features/policy-members/index.js';

const H = 'household-verma';
const member = (memberId, name, relationship, householdId = H) => ({ memberId, householdId, name, relationship });
const printedRow = (rowKey, printedName, relationPrinted) => ({ rowKey, printedName, relationPrinted });
// householdId is required by the matcher (a missing one answers nobody), so every call states the owner household.
const propose = args => proposeMatches({ householdId: H, ...args });
const byKey = results => Object.fromEntries(results.map(result => [result.rowKey, result]));

test('exact name match strips honorifics, folds case and ignores token order', () => {
  const household = [member('m-sunita', 'sunita verma', 'mother')];
  for (const printedName of ['Smt. Sunita Verma', 'MRS SUNITA VERMA', 'Verma Sunita', 'Dr. Sunita  Verma']) {
    const [result] = propose({ printed: [printedRow('1', printedName, 'Mother')], household, ownerIsProposer: true });
    assert.deepEqual([result.memberId, result.basis], ['m-sunita', 'name'], printedName);
  }
  for (const honorific of ['Mr', 'Mrs', 'Ms', 'Smt', 'Shri', 'Master', 'Miss', 'Dr']) {
    const [result] = propose({ printed: [printedRow('1', `${honorific} Sunita Verma`, 'Other')], household, ownerIsProposer: false });
    assert.equal(result.memberId, 'm-sunita', `honorific ${honorific}`);
  }
});

test('never a partial name match', () => {
  const household = [member('m-sunita', 'Sunita Verma', 'mother'), member('m-rohan', 'Rohan Verma', 'son')];
  const results = propose({
    printed: [printedRow('1', 'Sunita', 'Other'), printedRow('2', 'Rohan Varma', 'Other'), printedRow('3', 'Sunita Kumari Verma', 'Other')],
    household, ownerIsProposer: false,
  });
  for (const result of results) assert.deepEqual([result.memberId, result.basis], [null, 'none'], result.rowKey);
});

test('two members with the same first name each match only their full name', () => {
  const household = [member('m-anil-v', 'Anil Verma', 'father'), member('m-anil-k', 'Anil Kumar', 'son')];
  const results = byKey(propose({
    printed: [printedRow('1', 'Anil Kumar', 'Son'), printedRow('2', 'Mr Anil Verma', 'Father'), printedRow('3', 'Anil', 'Brother')],
    household, ownerIsProposer: false,
  }));
  assert.equal(results['1'].memberId, 'm-anil-k');
  assert.equal(results['2'].memberId, 'm-anil-v');
  assert.equal(results['3'].memberId, null);
});

test('two household members with the same full name are ambiguous: nobody is matched', () => {
  const household = [member('a', 'Asha Verma', 'self'), member('b', 'Asha Verma', 'other')];
  const [result] = propose({ printed: [printedRow('1', 'Asha Verma', 'Self')], household, ownerIsProposer: false });
  assert.deepEqual([result.memberId, result.basis], [null, 'none']);
});

test('relation-only match needs exactly one household member with that relation', () => {
  const household = [member('m-sunita', 'Sunita Verma', 'mother'), member('m-ravi', 'Ravi Verma', 'spouse')];
  const [result] = propose({ printed: [printedRow('1', 'Smt Savitri Devi', 'Mother')], household, ownerIsProposer: true });
  assert.deepEqual([result.memberId, result.basis, result.relationToOwner], ['m-sunita', 'relation', 'mother']);
});

test('ambiguous relation: two sons or two daughters in the household means the step asks', () => {
  for (const [relation, printedRelation] of [['son', 'Son'], ['daughter', 'Daughter']]) {
    const household = [member('c1', 'Kabir Verma', relation), member('c2', 'Arjun Verma', relation)];
    const [result] = propose({ printed: [printedRow('1', 'Nobody Known', printedRelation)], household, ownerIsProposer: true });
    assert.deepEqual([result.memberId, result.basis], [null, 'none'], relation);
    assert.equal(result.relationToOwner, relation);
  }
});

test('missing household member: printed spouse with no spouse in the household is not matched', () => {
  const household = [member('m-kabir', 'Kabir Verma', 'son')];
  const [result] = propose({ printed: [printedRow('1', 'Ravi Verma', 'Spouse')], household, ownerIsProposer: true });
  assert.deepEqual([result.memberId, result.basis], [null, 'none']);
});

test('owner is not the proposer: relationToOwner is null and relation never selects a member', () => {
  const household = [member('m-owner', 'Kabir Verma', 'self'), member('m-father', 'Ravi Verma', 'father'), member('m-gran', 'Sunita Verma', 'mother')];
  const printed = [printedRow('1', 'Ravi Verma', 'Self'), printedRow('2', 'Kabir Verma', 'Son'), printedRow('3', 'Unlisted Person', 'Mother')];
  const results = byKey(propose({ printed, household, ownerIsProposer: false }));
  for (const result of Object.values(results)) assert.equal(result.relationToOwner, null, result.rowKey);
  assert.deepEqual([results['1'].memberId, results['1'].basis], ['m-father', 'name']);
  assert.deepEqual([results['2'].memberId, results['2'].basis], ['m-owner', 'name']);
  assert.deepEqual([results['3'].memberId, results['3'].basis], [null, 'none']);
});

test('owner is the proposer: printed relation is copied to relationToOwner', () => {
  const household = [member('m-ravi', 'Ravi Verma', 'spouse')];
  const results = byKey(propose({
    printed: [printedRow('1', 'Asha Verma', 'Self (Proposer)'), printedRow('2', 'Ravi Verma', 'Husband'), printedRow('3', 'Kabir Verma', 'Beta'), printedRow('4', 'Q', 'Unknownword')],
    household, ownerIsProposer: true,
  }));
  assert.deepEqual([results['1'].relationToOwner, results['2'].relationToOwner, results['3'].relationToOwner], ['self', 'spouse', 'son']);
  assert.equal(results['4'].relationToOwner, null);
});

test('extractor read nobody: empty printed list gives an empty result, no invented row', () => {
  assert.deepEqual(propose({ printed: [], household: [member('m1', 'Asha Verma', 'self')], ownerIsProposer: true }), []);
  assert.deepEqual(propose({ printed: undefined, household: [], ownerIsProposer: false }), []);
});

test('no cross-household match: a member of another household is never returned', () => {
  const household = [
    member('m-asha', 'Asha Verma', 'self'), member('m-ravi', 'Ravi Verma', 'spouse'),
    member('m-stranger', 'Sunita Verma', 'mother', 'household-other'),
  ];
  const results = byKey(propose({
    printed: [printedRow('1', 'Sunita Verma', 'Mother'), printedRow('2', 'Ravi Verma', 'Spouse')], household, ownerIsProposer: true,
  }));
  assert.equal(results['1'].memberId, null);
  assert.equal(results['2'].memberId, 'm-ravi');
  const stated = propose({ printed: [printedRow('1', 'Sunita Verma', 'Mother')], household, ownerIsProposer: true, householdId: 'household-other' });
  assert.equal(stated[0].memberId, 'm-stranger');
  // Without a stated household nothing is trusted: a majority guess could pick another family's members as the account owner's.
  const unstated = proposeMatches({ printed: [printedRow('1', 'Ravi Verma', 'Spouse')], household: [household[0], household[1]], ownerIsProposer: true });
  assert.deepEqual(unstated, [], 'no householdId gives no match, even when one household is the clear majority');
});

test('F4 householdId is required: missing, empty or non-string answers an empty list', () => {
  const household = [member('m-ravi', 'Ravi Verma', 'spouse')];
  const printed = [printedRow('1', 'Ravi Verma', 'Spouse')];
  for (const householdId of [undefined, null, '', 42]) assert.deepEqual(proposeMatches({ printed, household, ownerIsProposer: true, householdId }), [], String(householdId));
  assert.equal(proposeMatches({ printed, household, ownerIsProposer: true, householdId: H })[0].memberId, 'm-ravi');
});

test('F5 a printed name with a contradicting specific relation is not matched (a father is not his same-named son)', () => {
  const household = [member('m-owner', 'Asha Verma', 'self'), member('m-ramesh-son', 'Ramesh Kumar', 'son')];
  const [fatherRow] = propose({ printed: [printedRow('1', 'Ramesh Kumar', 'Father')], household, ownerIsProposer: true });
  assert.deepEqual([fatherRow.memberId, fatherRow.basis, fatherRow.relationToOwner], [null, 'none', 'father']);
  // The same name with the agreeing relation still matches, and an other/in_law printed relation never blocks a name match.
  const [sonRow] = propose({ printed: [printedRow('1', 'Ramesh Kumar', 'Son')], household, ownerIsProposer: true });
  assert.deepEqual([sonRow.memberId, sonRow.basis], ['m-ramesh-son', 'name']);
  for (const vague of ['Nephew', 'Father-in-law']) {
    const [row] = propose({ printed: [printedRow('1', 'Ramesh Kumar', vague)], household, ownerIsProposer: true });
    assert.equal(row.memberId, 'm-ramesh-son', vague);
  }
  // Owner is not the proposer: printed relations say nothing about the owner, so the name alone decides (unchanged).
  const [notProposer] = propose({ printed: [printedRow('1', 'Ramesh Kumar', 'Father')], household, ownerIsProposer: false });
  assert.equal(notProposer.memberId, 'm-ramesh-son');
});

test('G5 a household member with no relationship (null or not an enum value) can still be matched by name', () => {
  for (const relationship of [null, undefined, '', 'cousin']) {
    const household = [member('m-ramesh', 'Ramesh Kumar', relationship)];
    const [row] = propose({ printed: [printedRow('1', 'Ramesh Kumar', 'Father')], household, ownerIsProposer: true });
    assert.deepEqual([row.memberId, row.basis, row.relationToOwner], ['m-ramesh', 'name', 'father'], String(relationship));
  }
});

test('one household member is never assigned to two printed rows', () => {
  const household = [member('m-sunita', 'Sunita Verma', 'mother'), member('m-kabir', 'Kabir Verma', 'son')];
  const twice = propose({ printed: [printedRow('1:0:2', 'Sunita Verma', 'Mother'), printedRow('1:0:1', 'Sunita Verma', 'Mother')], household, ownerIsProposer: true });
  const assigned = twice.filter(result => result.memberId === 'm-sunita');
  assert.equal(assigned.length, 1);
  assert.equal(twice.find(result => result.rowKey === '1:0:1').memberId, 'm-sunita');
  assert.deepEqual([twice.find(result => result.rowKey === '1:0:2').memberId, twice.find(result => result.rowKey === '1:0:2').basis], [null, 'none']);
  // Two printed sons, one household son: telling them apart would be a guess, so neither is matched.
  const sons = propose({ printed: [printedRow('1', 'Unknown One', 'Son'), printedRow('2', 'Unknown Two', 'Son')], household, ownerIsProposer: true });
  assert.deepEqual(sons.map(result => result.memberId), [null, null]);
  // A name claim wins over a relation claim on the same member.
  const mixed = byKey(propose({ printed: [printedRow('1', 'Someone Else', 'Son'), printedRow('2', 'Kabir Verma', 'Son')], household, ownerIsProposer: true }));
  assert.deepEqual([mixed['1'].memberId, mixed['2'].memberId], [null, 'm-kabir']);
});

test('output is deterministic and independent of input order', () => {
  const household = [member('m-asha', 'Asha Verma', 'self'), member('m-ravi', 'Ravi Verma', 'spouse'), member('m-kabir', 'Kabir Verma', 'son'), member('m-sunita', 'Sunita Verma', 'mother')];
  const printed = [printedRow('1:0:0', 'Asha Verma', 'Self'), printedRow('1:0:1', 'Ravi', 'Spouse'), printedRow('1:0:2', 'Kabir Verma', 'Son'), printedRow('1:0:3', 'Smt Sunita Verma', 'Mother')];
  const first = propose({ printed, household, ownerIsProposer: true });
  assert.deepEqual(propose({ printed, household, ownerIsProposer: true }), first);
  const shuffled = propose({ printed: [printed[3], printed[1], printed[0], printed[2]], household: [household[2], household[0], household[3], household[1]], ownerIsProposer: true });
  assert.deepEqual(shuffled, first);
  assert.deepEqual(byKey(first)['1:0:1'].memberId, 'm-ravi');
});
