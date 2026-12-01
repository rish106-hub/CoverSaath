// Tests for the pure holding setup machine (chat-quality plan T2.1). Synthetic household L-S2 only: Ravi Verma (Self/owner),
// Asha Verma (Spouse, Hypertension declared and not listed), Kabir Verma (Son), Sunita Verma (Mother, Diabetes Mellitus listed).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUTTON_KINDS, CONDITIONS, HOLDING_SETUP_VERSION as CONTRACT_VERSION, SETUP_STEPS as CONTRACT_STEPS, SETUP_WORDING, TYPED_INPUTS, validateTypedInput,
} from '../src/contracts/holding-setup.js';
import {
  HOLDING_SETUP_VERSION, SETUP_STEPS, checkSetupAnswer, describeStep, nextStep, setupRevision,
} from '../src/features/holding-setup/index.js';

const deepFreeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const member = (rowId, displayName, relationToOwner, overrides = {}) => ({
  rowId, state: 'confirmed', memberId: `m-${rowId}`, displayName, relationToOwner, conditionsAnsweredAt: null, insurerCheckAnsweredAt: null, ...overrides,
});

const ANSWERED = '2026-11-30T00:00:00.000Z';

const household = (overrides = {}) => ({
  profileConfirmed: true,
  members: [
    member('r1', 'Ravi Verma', 'self', { conditionsAnsweredAt: ANSWERED }),
    member('r2', 'Asha Verma', 'spouse', { conditionsAnsweredAt: ANSWERED }),
    member('r3', 'Kabir Verma', 'son', { conditionsAnsweredAt: ANSWERED }),
    member('r4', 'Sunita Verma', 'mother', { conditionsAnsweredAt: ANSWERED }),
  ],
  declarations: [
    { memberId: 'm-r2', conditionId: 'hypertension', declaredToInsurer: null, listed: false, declarationId: 'd-r2' },
    { memberId: 'm-r4', conditionId: 'diabetes', conditionLabel: 'Diabetes Mellitus', declaredToInsurer: null, listed: true, declarationId: 'listed:r4:diabetes' },
  ],
  now: ANSWERED,
  ...overrides,
});

test('SETUP_STEPS and version are the pinned values', () => {
  assert.deepEqual(SETUP_STEPS, ['confirm_policy', 'confirm_people', 'declare_conditions', 'check_declared', 'ready']);
  assert.equal(HOLDING_SETUP_VERSION, 'holding-setup/v1');
  assert.deepEqual(CONTRACT_STEPS, SETUP_STEPS);
  assert.equal(CONTRACT_VERSION, HOLDING_SETUP_VERSION);
  assert.equal(SETUP_WORDING.legalReview, 'pending');
});

test('fixed order: each step follows the one before it', () => {
  assert.equal(nextStep({ profileConfirmed: false, members: [], declarations: [] }), 'confirm_policy');
  assert.equal(nextStep({ profileConfirmed: true, members: [], declarations: [] }), 'confirm_people');
  const unconfirmedRead = { profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' })], declarations: [] };
  assert.equal(nextStep(unconfirmedRead), 'confirm_people');
  const needConditions = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  assert.equal(nextStep(needConditions), 'declare_conditions');
  assert.equal(nextStep(household()), 'check_declared');
  const nothingToAsk = household({ declarations: [household().declarations[1]] });
  assert.equal(nextStep(nothingToAsk), 'ready');
});

test('no skip: later data never lets an earlier step be passed', () => {
  const answeredButUnconfirmedPolicy = household({ profileConfirmed: false });
  assert.equal(nextStep(answeredButUnconfirmedPolicy), 'confirm_policy');
  const withDeclarations = household({ members: household().members.map((row, index) => (index === 1 ? { ...row, state: 'read' } : row)) });
  assert.equal(nextStep(withDeclarations), 'confirm_people');
  for (const members of [[], [member('r1', 'Ravi Verma', 'self', { state: 'not_on_policy' })]]) {
    assert.notEqual(nextStep({ profileConfirmed: true, members, declarations: [] }), 'declare_conditions');
    assert.equal(nextStep({ profileConfirmed: true, members, declarations: [] }), 'confirm_people');
  }
});

test('resumable: pure, repeatable, input never mutated', () => {
  const state = deepFreeze(household());
  assert.deepEqual(nextStep(state), nextStep(state));
  assert.deepEqual(describeStep(state), describeStep(state));
  assert.doesNotThrow(() => describeStep(state));
  assert.doesNotThrow(() => setupRevision(state));
  assert.doesNotThrow(() => checkSetupAnswer(state, { step: 'check_declared', ifMatch: 0, inputKind: 'tap', answers: {} }));
});

test('check step asks only the unlisted declaration, never the listed one', () => {
  const view = describeStep(household());
  assert.equal(view.step, 'check_declared');
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].memberId, 'm-r2');
  assert.equal(view.items[0].conditionId, 'hypertension');
  assert.equal(view.items[0].declarationId, 'd-r2');
  assert.match(view.items[0].question, /Asha Verma/);
  assert.match(view.items[0].question, /Hypertension/);
  assert.ok(!view.items.some(item => /Diabetes/.test(item.question)));
  assert.ok(!JSON.stringify(view).includes('Sunita'));
  const answered = household({ members: household().members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) });
  assert.equal(nextStep(answered), 'ready');
});

test('ready lists one line per confirmed member with relation and condition, and exactly three suggested questions', () => {
  const ready = household({ members: household().members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) });
  const view = describeStep(ready);
  assert.equal(view.step, 'ready');
  assert.equal(view.summary.lines.length, 4);
  assert.ok(view.summary.lines.some(line => line.startsWith('Mother (Sunita Verma)') && line.includes('Diabetes Mellitus')));
  assert.ok(view.summary.lines.some(line => line.startsWith('Spouse (Asha Verma)') && line.includes('Hypertension')));
  assert.ok(view.summary.lines.some(line => line.startsWith('Me (Ravi Verma)')));
  assert.equal(view.summary.suggestedQuestions.length, 3);
  assert.equal(new Set(view.summary.suggestedQuestions).size, 3);
  const fixed = describeStep(household({ declarations: [] })).summary.suggestedQuestions;
  assert.equal(fixed.length, 3);
});

test('buttons: only the four button kinds, relation labels and condition chips are pinned', () => {
  assert.deepEqual(BUTTON_KINDS, ['confirm', 'choose_one', 'choose_many', 'yes_no_unsure']);
  const people = describeStep({ profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' })], declarations: [] });
  assert.deepEqual(people.items[0].relationButtons.map(button => button.label), [
    'Me', 'Spouse', 'Son', 'Daughter', 'Mother', 'Father', 'Brother or sister', 'In-law', 'Someone else',
  ]);
  const conditions = describeStep(household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) }));
  const chips = conditions.items[0].buttons;
  assert.equal(chips.length, 10);
  assert.deepEqual(chips.slice(0, 9).map(chip => chip.value), CONDITIONS);
  assert.equal(chips[9].label, 'None');
  const kinds = new Set();
  const policy = describeStep({ profileConfirmed: false, members: [], declarations: [] });
  policy.buttons.forEach(button => kinds.add(button.kind));
  people.items.forEach(item => { item.actions.forEach(action => kinds.add(action.kind)); kinds.add(item.relationKind); });
  conditions.items.forEach(item => kinds.add(item.kind));
  describeStep(household()).items.forEach(item => kinds.add(item.kind));
  for (const kind of kinds) assert.ok(BUTTON_KINDS.includes(kind), kind);
  // Typed input is only ever an edge option naming one of the two typed inputs.
  const typedNames = [...people.items[0].edgeOptions, ...people.edgeOptions, ...conditions.items[0].edgeOptions].map(option => option.typedInput);
  for (const name of typedNames) assert.ok(Object.keys(TYPED_INPUTS).includes(name), name);
});

test('typed input length boundaries', () => {
  const text = length => 'a'.repeat(length);
  for (const [length, ok] of [[0, false], [1, false], [2, true], [60, true], [61, false]]) {
    assert.equal(validateTypedInput('other_condition_label', text(length)).ok, ok, `other_condition_label ${length}`);
  }
  for (const [length, ok] of [[0, false], [1, true], [80, true], [81, false]]) {
    assert.equal(validateTypedInput('member_name_fix', text(length)).ok, ok, `member_name_fix ${length}`);
  }
  assert.equal(validateTypedInput('member_name_fix', '   ').ok, false);
  assert.equal(validateTypedInput('diabetes_note', 'abc').ok, false);
});

test('typed text is rejected outside the two typed inputs', () => {
  const people = { profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' })], declarations: [] };
  const base = { step: 'confirm_people', ifMatch: setupRevision(people) };
  const tap = { rowId: 'r1', action: 'confirm', relationToOwner: 'self' };
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'tap', answers: { members: [tap] } }).ok, true);
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'tap', answers: { members: [{ ...tap, note: 'free text' }] } }).ok, false);
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'tap', answers: { members: [{ ...tap, relationToOwner: 'cousin' }] } }).ok, false);
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'typed', answers: { members: [{ ...tap, nameFix: 'Ravi K Verma' }] } }).ok, true);
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'tap', answers: { members: [{ ...tap, nameFix: 'Ravi K Verma' }] } }).ok, false);
  assert.equal(checkSetupAnswer(people, { ...base, inputKind: 'typed', answers: { members: [{ ...tap, nameFix: 'x'.repeat(81) }] } }).ok, false);

  const conditions = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  const conditionBase = { step: 'declare_conditions', ifMatch: setupRevision(conditions) };
  const row = (rowId, picks, extra = {}) => ({ rowId, conditions: picks, ...extra });
  const everyone = picks => ({ members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, picks)) });
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'tap', answers: everyone(['none']) }).ok, true);
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'tap', answers: everyone(['diabetes', 'none']) }).ok, false);
  const withOther = { members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, rowId === 'r2' ? ['other'] : ['none'], rowId === 'r2' ? { otherLabel: 'Migraine' } : {})) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: withOther }).ok, true);
  const shortLabel = { members: withOther.members.map(entry => (entry.otherLabel ? { ...entry, otherLabel: 'M' } : entry)) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: shortLabel }).ok, false);
  const strayLabel = { members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, ['none'], rowId === 'r1' ? { otherLabel: 'Migraine' } : {})) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: strayLabel }).ok, false);
});

test('ifMatch: stale or missing revisions are rejected with a coded result', () => {
  const state = household();
  const revision = setupRevision(state);
  assert.ok(Number.isInteger(revision));
  const answers = { items: [{ declarationId: 'd-r2', answer: 'yes' }] };
  const accepted = checkSetupAnswer(state, { step: 'check_declared', ifMatch: revision, inputKind: 'tap', answers });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.revision, revision);
  const stale = checkSetupAnswer(state, { step: 'check_declared', ifMatch: revision - 1, inputKind: 'tap', answers });
  assert.deepEqual([stale.ok, stale.code], [false, 'SETUP_REVISION_CONFLICT']);
  const missing = checkSetupAnswer(state, { step: 'check_declared', inputKind: 'tap', answers });
  assert.deepEqual([missing.ok, missing.code], [false, 'SETUP_ANSWER_INVALID']);
  const textual = checkSetupAnswer(state, { step: 'check_declared', ifMatch: String(revision), inputKind: 'tap', answers });
  assert.equal(textual.ok, false);
  // An accepted answer changes state, so the old revision is stale afterwards.
  const after = household({ members: state.members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) });
  assert.ok(setupRevision(after) > revision);
  assert.equal(checkSetupAnswer(after, { step: 'check_declared', ifMatch: revision, inputKind: 'tap', answers }).code, 'SETUP_REVISION_CONFLICT');
});

test('a step cannot be skipped by answering a later one', () => {
  const fresh = { profileConfirmed: false, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' })], declarations: [] };
  const skip = checkSetupAnswer(fresh, { step: 'confirm_people', ifMatch: setupRevision(fresh), inputKind: 'tap', answers: { members: [{ rowId: 'r1', action: 'confirm', relationToOwner: 'self' }] } });
  assert.deepEqual([skip.ok, skip.code], [false, 'SETUP_STEP_INVALID']);
  const done = checkSetupAnswer(fresh, { step: 'confirm_policy', ifMatch: setupRevision(fresh), inputKind: 'tap', answers: { choice: 'confirm' } });
  assert.equal(done.ok, true);
  const readyState = household({ declarations: [] });
  assert.equal(checkSetupAnswer(readyState, { step: 'ready', ifMatch: setupRevision(readyState), inputKind: 'tap', answers: {} }).code, 'SETUP_STEP_INVALID');
  assert.equal(checkSetupAnswer(readyState, { step: 'nonsense', ifMatch: setupRevision(readyState), inputKind: 'tap', answers: {} }).code, 'SETUP_STEP_INVALID');
});

test('people step with nobody read offers add-a-person and never completes with nobody confirmed', () => {
  const empty = { profileConfirmed: true, members: [], declarations: [] };
  const view = describeStep(empty);
  assert.equal(view.step, 'confirm_people');
  assert.equal(view.items.length, 0);
  assert.equal(view.edgeOptions[0].value, 'add_person');
  const base = { step: 'confirm_people', ifMatch: setupRevision(empty) };
  assert.equal(checkSetupAnswer(empty, { ...base, inputKind: 'tap', answers: { members: [] } }).code, 'SETUP_ANSWER_INVALID');
  const added = checkSetupAnswer(empty, { ...base, inputKind: 'typed', answers: { members: [], added: [{ name: 'Ravi Verma', relationToOwner: 'self' }] } });
  assert.equal(added.ok, true);
});

test('happy path walks five steps with buttons only', () => {
  let state = { profileConfirmed: false, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' }), member('r2', 'Asha Verma', 'spouse', { state: 'read' })], declarations: [] };
  const seen = [];
  const accept = (step, answers) => {
    const result = checkSetupAnswer(state, { step, ifMatch: setupRevision(state), inputKind: 'tap', answers });
    assert.equal(result.ok, true, JSON.stringify(result));
    seen.push(step);
  };
  accept('confirm_policy', { choice: 'confirm' });
  state = { ...state, profileConfirmed: true };
  accept('confirm_people', { members: [{ rowId: 'r1', action: 'confirm', relationToOwner: 'self' }, { rowId: 'r2', action: 'confirm', relationToOwner: 'spouse' }] });
  state = { ...state, members: state.members.map(row => ({ ...row, state: 'confirmed' })) };
  accept('declare_conditions', { members: [{ rowId: 'r1', conditions: ['none'] }, { rowId: 'r2', conditions: ['hypertension'] }] });
  state = {
    ...state,
    members: state.members.map(row => ({ ...row, conditionsAnsweredAt: ANSWERED })),
    declarations: [{ memberId: 'm-r2', conditionId: 'hypertension', declaredToInsurer: null, listed: false, declarationId: 'd-r2' }],
  };
  accept('check_declared', { items: [{ declarationId: 'd-r2', answer: 'unsure' }] });
  state = { ...state, members: state.members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) };
  assert.equal(nextStep(state), 'ready');
  assert.deepEqual(seen, ['confirm_policy', 'confirm_people', 'declare_conditions', 'check_declared']);
});

test('check step: two declarations of the same member and condition are two items, and the step can be completed (T2.R1 check 4)', () => {
  const twoOther = household({
    declarations: [
      { memberId: 'm-r2', conditionId: 'other', conditionLabel: 'Migraine', declaredToInsurer: null, listed: false, declarationId: 'd-a' },
      { memberId: 'm-r2', conditionId: 'other', conditionLabel: 'Sciatica', declaredToInsurer: null, listed: false, declarationId: 'd-b' },
      { memberId: 'm-r2', conditionId: 'hypertension', declaredToInsurer: null, listed: false, declarationId: 'd-c' },
      { memberId: 'm-r2', conditionId: 'hypertension', declaredToInsurer: null, listed: false, declarationId: 'd-d' },
    ],
  });
  const view = describeStep(twoOther);
  assert.deepEqual(view.items.map(item => item.declarationId), ['d-a', 'd-b', 'd-c', 'd-d']);
  const submit = items => checkSetupAnswer(twoOther, { step: 'check_declared', ifMatch: setupRevision(twoOther), inputKind: 'tap', answers: { items } });
  const all = ['d-a', 'd-b', 'd-c', 'd-d'].map(declarationId => ({ declarationId, answer: 'no' }));
  const done = submit(all);
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.deepEqual(done.answers.items.map(item => item.declarationId), ['d-a', 'd-b', 'd-c', 'd-d']);
  // Answering one twice and another never is still refused: every offered declaration exactly once.
  assert.equal(submit([all[0], all[0], all[2], all[3]]).code, 'SETUP_ANSWER_INVALID');
  assert.equal(submit(all.slice(0, 3)).code, 'SETUP_ANSWER_INVALID');
  // The old member-and-condition key is no longer an answer.
  assert.equal(submit([{ memberId: 'm-r2', conditionId: 'other', answer: 'no' }]).code, 'SETUP_ANSWER_INVALID');
});

test('policy step: candidateId is optional in shape, must be a plain string, and is echoed in the normalised answer (T2.R1 check 6)', () => {
  const fresh = { profileConfirmed: false, members: [], declarations: [] };
  const submit = answers => checkSetupAnswer(fresh, { step: 'confirm_policy', ifMatch: setupRevision(fresh), inputKind: 'tap', answers });
  assert.deepEqual(submit({ choice: 'confirm', candidateId: 'cand-1' }).answers, { choice: 'confirm', candidateId: 'cand-1' });
  assert.equal(submit({ choice: 'confirm' }).ok, true, 'the service, not the machine, refuses a missing candidate with a conflict');
  for (const bad of [7, '', null, 'x'.repeat(201)]) assert.equal(submit({ choice: 'confirm', candidateId: bad }).code, 'SETUP_ANSWER_INVALID');
});

test('people step: a second "Me" is refused, against a confirmed self row and inside one answer (T2.R1 check 8)', () => {
  const withSelf = { profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self'), member('r2', 'Asha Verma', 'spouse', { state: 'read' })], declarations: [] };
  const submit = (state, answers, inputKind = 'tap') => checkSetupAnswer(state, { step: 'confirm_people', ifMatch: setupRevision(state), inputKind, answers });
  assert.equal(submit(withSelf, { members: [{ rowId: 'r2', action: 'confirm', relationToOwner: 'spouse' }] }).ok, true);
  const second = submit(withSelf, { members: [{ rowId: 'r2', action: 'confirm', relationToOwner: 'self' }] });
  assert.deepEqual([second.ok, second.code, second.reason], [false, 'SETUP_ANSWER_INVALID', 'second_self']);
  const addedSecond = submit(withSelf, { members: [{ rowId: 'r2', action: 'not_on_policy' }], added: [{ name: 'Ravi V', relationToOwner: 'self' }] }, 'typed');
  assert.equal(addedSecond.reason, 'second_self');
  const twoRows = { profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' }), member('r2', 'Ravi V', 'self', { state: 'read' })], declarations: [] };
  const both = submit(twoRows, { members: [{ rowId: 'r1', action: 'confirm', relationToOwner: 'self' }, { rowId: 'r2', action: 'confirm', relationToOwner: 'self' }] });
  assert.equal(both.reason, 'second_self');
  assert.equal(submit(twoRows, { members: [{ rowId: 'r1', action: 'confirm', relationToOwner: 'self' }, { rowId: 'r2', action: 'not_on_policy' }] }).ok, true);
});

test('RM2.6: confirm_policy offers "Something else"; people items carry page, suggested relation, age band and self question', () => {
  const policy = describeStep({ profileConfirmed: false, members: [], declarations: [] });
  assert.deepEqual(policy.edgeOptions, [{ value: 'something_else', label: SETUP_WORDING.confirm_policy.somethingElseLabel }]);
  const people = describeStep({
    profileConfirmed: true,
    members: [
      member('r1', 'Ravi Verma', 'self', { state: 'read', memberId: null, relationPrinted: 'self', page: 1 }),
      member('r2', 'Asha Verma', 'spouse', { state: 'read', memberId: null, relationPrinted: 'spouse', page: 2 }),
    ],
    declarations: [],
  });
  assert.deepEqual(people.items.map(item => [item.page, item.suggestedRelation, item.ageBand]), [[1, 'self', null], [2, 'spouse', null]]);
  assert.equal(people.items[0].selfQuestion, SETUP_WORDING.confirm_people.selfQuestion('Ravi Verma'));
  assert.equal(people.items[1].selfQuestion, null);
});
