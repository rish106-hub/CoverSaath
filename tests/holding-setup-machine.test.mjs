// Tests for the pure holding setup machine (chat-quality plan T2.1, holding-setup/v2 from RM2.4). Synthetic household L-S2 only: Ravi Verma
// (Self/owner), Asha Verma (Spouse, Hypertension declared and not listed), Kabir Verma (Son), Sunita Verma (Mother, Diabetes Mellitus listed).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUTTON_KINDS, CONDITIONS, HOLDING_SETUP_VERSION as CONTRACT_VERSION, SETUP_STEPS as CONTRACT_STEPS, SETUP_WORDING, TYPED_INPUTS, validateTypedInput,
} from '../src/contracts/holding-setup.js';
import {
  HOLDING_SETUP_VERSION, SETUP_STEPS, checkSetupAnswer, describeStep, nextStep, setupRevision,
} from '../src/features/holding-setup/index.js';
import { disputedIdsOf, encodeDisputes } from '../src/features/holding-setup/index.js';
import { isDisputedLabel } from '../src/backend/services/listed-disputes-join.js';

const deepFreeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
};

const member = (rowId, displayName, relationToOwner, overrides = {}) => ({
  rowId, state: 'confirmed', memberId: `m-${rowId}`, displayName, relationToOwner, page: 1, conditionsAnsweredAt: null, insurerCheckAnsweredAt: null, ...overrides,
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
  assert.deepEqual(SETUP_STEPS, ['confirm_policy', 'confirm_people', 'declared_conditions', 'other_conditions', 'ready']);
  assert.equal(HOLDING_SETUP_VERSION, 'holding-setup/v2');
  assert.deepEqual(CONTRACT_STEPS, SETUP_STEPS);
  assert.equal(CONTRACT_VERSION, HOLDING_SETUP_VERSION);
  assert.equal(SETUP_WORDING.legalReview, 'pending');
});

test('fixed order: each step follows the one before it; other_conditions only with the flag on', () => {
  assert.equal(nextStep({ profileConfirmed: false, members: [], declarations: [] }), 'confirm_policy');
  assert.equal(nextStep({ profileConfirmed: true, members: [], declarations: [] }), 'confirm_people');
  const unconfirmedRead = { profileConfirmed: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' })], declarations: [] };
  assert.equal(nextStep(unconfirmedRead), 'confirm_people');
  const needConditions = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  assert.equal(nextStep(needConditions), 'declared_conditions');
  assert.equal(nextStep({ ...needConditions, otherConditionsEnabled: true }), 'declared_conditions');
  assert.equal(nextStep(household()), 'ready', 'flag off: step 5 never appears');
  for (const flag of [false, undefined, 'true', 1]) assert.equal(nextStep(household({ otherConditionsEnabled: flag })), 'ready', `flag value ${String(flag)}`);
  assert.equal(nextStep(household({ otherConditionsEnabled: true })), 'other_conditions');
  const answered = household({ otherConditionsEnabled: true, members: household().members.map(row => ({ ...row, insurerCheckAnsweredAt: ANSWERED })) });
  assert.equal(nextStep(answered), 'ready');
});

test('no skip: later data never lets an earlier step be passed', () => {
  const answeredButUnconfirmedPolicy = household({ profileConfirmed: false });
  assert.equal(nextStep(answeredButUnconfirmedPolicy), 'confirm_policy');
  const withDeclarations = household({ members: household().members.map((row, index) => (index === 1 ? { ...row, state: 'read' } : row)) });
  assert.equal(nextStep(withDeclarations), 'confirm_people');
  for (const members of [[], [member('r1', 'Ravi Verma', 'self', { state: 'not_on_policy' })]]) {
    assert.notEqual(nextStep({ profileConfirmed: true, members, declarations: [] }), 'declared_conditions');
    assert.equal(nextStep({ profileConfirmed: true, members, declarations: [] }), 'confirm_people');
  }
});

test('resumable: pure, repeatable, input never mutated', () => {
  const state = deepFreeze(household());
  assert.deepEqual(nextStep(state), nextStep(state));
  assert.deepEqual(describeStep(state), describeStep(state));
  assert.doesNotThrow(() => describeStep(state));
  assert.doesNotThrow(() => setupRevision(state));
  assert.doesNotThrow(() => checkSetupAnswer(state, { step: 'other_conditions', ifMatch: 0, inputKind: 'tap', answers: {} }));
});

test('other step (flag on) asks every confirmed member once, with the 9 conditions and no None; save and skip buttons', () => {
  const view = describeStep(household({ otherConditionsEnabled: true }));
  assert.equal(view.step, 'other_conditions');
  assert.equal(view.version, 'holding-setup/v2');
  assert.deepEqual(view.items.map(item => item.rowId), ['r1', 'r2', 'r3', 'r4']);
  for (const item of view.items) {
    assert.deepEqual(item.buttons.map(button => button.value), CONDITIONS);
    assert.deepEqual(item.edgeOptions.map(option => [option.value, option.typedInput]), [['other', 'other_condition_label']]);
    assert.deepEqual(Object.keys(item).sort(), ['buttons', 'displayName', 'edgeOptions', 'kind', 'memberId', 'relationToOwner', 'rowId']);
  }
  assert.deepEqual(view.buttons.map(button => [button.kind, button.value]), [['confirm', 'save'], ['confirm', 'skip']]);
  const answered = household({ otherConditionsEnabled: true, members: household().members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) });
  assert.deepEqual(describeStep(answered).items.map(item => item.rowId), ['r1', 'r3', 'r4']);
});

test('declared step: one item per confirmed member with listed chips, 9 chips plus none, other and not_sure edge options', () => {
  const state = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  const view = describeStep(state);
  assert.equal(view.step, 'declared_conditions');
  assert.deepEqual(view.items.map(item => item.rowId), ['r1', 'r2', 'r3', 'r4']);
  const sunita = view.items.find(item => item.rowId === 'r4');
  assert.deepEqual(sunita.listed, [{ conditionId: 'diabetes', key: 'diabetes', label: 'Diabetes Mellitus', kept: true, page: 1 }]);
  assert.deepEqual(view.items.find(item => item.rowId === 'r1').listed, []);
  assert.equal(view.items.find(item => item.rowId === 'r1').question, SETUP_WORDING.declared_conditions.promptNothingListed('Ravi Verma'));
  assert.equal(sunita.question, SETUP_WORDING.declared_conditions.prompt('Sunita Verma'));
  assert.equal(view.prompt, view.items[0].question);
  assert.deepEqual(sunita.buttons.map(button => button.value), [...CONDITIONS, 'none']);
  assert.deepEqual(sunita.edgeOptions, [
    { value: 'other', label: 'Other condition', typedInput: 'other_condition_label' },
    { value: 'not_sure', label: 'Not sure' },
  ]);
  // A dispute is a reading note, not a button: the listed array is the same whether or not the person disputed, except that the chip is no longer pre-ticked (kept: false, #504).
  const disputed = describeStep({ ...state, declarations: state.declarations.map(item => (item.listed ? { ...item, disputedListed: true } : item)) });
  assert.deepEqual(disputed.items.find(item => item.rowId === 'r4').listed, sunita.listed.map(chip => ({ ...chip, kept: false })));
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

test('buttons: only the three button kinds, relation labels and condition chips are pinned', () => {
  assert.deepEqual(BUTTON_KINDS, ['confirm', 'choose_one', 'choose_many']);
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
  describeStep(household({ otherConditionsEnabled: true })).items.forEach(item => kinds.add(item.kind));
  describeStep(household({ otherConditionsEnabled: true })).buttons.forEach(button => kinds.add(button.kind));
  for (const kind of kinds) assert.ok(BUTTON_KINDS.includes(kind), kind);
  // Typed input is only ever an edge option naming one of the two typed inputs.
  const typedNames = [...people.items[0].edgeOptions, ...people.edgeOptions, ...conditions.items[0].edgeOptions].map(option => option.typedInput).filter(Boolean);
  assert.equal(typedNames.length, 3);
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
  const conditionBase = { step: 'declared_conditions', ifMatch: setupRevision(conditions) };
  const row = (rowId, added, extra = {}) => ({ rowId, keptListed: rowId === 'r4' ? ['diabetes'] : [], added, ...extra });
  const everyone = added => ({ members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, added)) });
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'tap', answers: everyone(['none']) }).ok, true);
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'tap', answers: everyone(['asthma', 'none']) }).ok, false);
  const withOther = { members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, rowId === 'r2' ? ['other'] : ['none'], rowId === 'r2' ? { otherLabel: 'Migraine' } : {})) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: withOther }).ok, true);
  const shortLabel = { members: withOther.members.map(entry => (entry.otherLabel ? { ...entry, otherLabel: 'M' } : entry)) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: shortLabel }).ok, false);
  const strayLabel = { members: ['r1', 'r2', 'r3', 'r4'].map(rowId => row(rowId, ['none'], rowId === 'r1' ? { otherLabel: 'Migraine' } : {})) };
  assert.equal(checkSetupAnswer(conditions, { ...conditionBase, inputKind: 'typed', answers: strayLabel }).ok, false);
});

test('ifMatch: stale or missing revisions are rejected with a coded result', () => {
  const state = household({ otherConditionsEnabled: true });
  const revision = setupRevision(state);
  assert.ok(Number.isInteger(revision));
  const answers = { choice: 'skip' };
  const accepted = checkSetupAnswer(state, { step: 'other_conditions', ifMatch: revision, inputKind: 'tap', answers });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.revision, revision);
  const stale = checkSetupAnswer(state, { step: 'other_conditions', ifMatch: revision - 1, inputKind: 'tap', answers });
  assert.deepEqual([stale.ok, stale.code], [false, 'SETUP_REVISION_CONFLICT']);
  const missing = checkSetupAnswer(state, { step: 'other_conditions', inputKind: 'tap', answers });
  assert.deepEqual([missing.ok, missing.code, missing.reason], [false, 'SETUP_ANSWER_INVALID', 'if_match_missing']);
  for (const bad of [String(revision), 1.5, null, NaN]) assert.equal(checkSetupAnswer(state, { step: 'other_conditions', ifMatch: bad, inputKind: 'tap', answers }).code, 'SETUP_ANSWER_INVALID', String(bad));
  // An accepted answer changes state, so the old revision is stale afterwards.
  const after = household({ otherConditionsEnabled: true, members: state.members.map(row => (row.rowId === 'r2' ? { ...row, insurerCheckAnsweredAt: ANSWERED } : row)) });
  assert.ok(setupRevision(after) > revision);
  assert.equal(checkSetupAnswer(after, { step: 'other_conditions', ifMatch: revision, inputKind: 'tap', answers }).code, 'SETUP_REVISION_CONFLICT');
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

test('happy path walks the steps with buttons only (flag on)', () => {
  let state = { profileConfirmed: false, otherConditionsEnabled: true, members: [member('r1', 'Ravi Verma', 'self', { state: 'read' }), member('r2', 'Asha Verma', 'spouse', { state: 'read' })], declarations: [] };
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
  accept('declared_conditions', { members: [{ rowId: 'r1', keptListed: [], added: ['none'] }, { rowId: 'r2', keptListed: [], added: ['hypertension'], notSure: true }] });
  state = {
    ...state,
    members: state.members.map(row => ({ ...row, conditionsAnsweredAt: ANSWERED })),
    declarations: [{ memberId: 'm-r2', conditionId: 'hypertension', declaredToInsurer: null, listed: false, declarationId: 'd-r2' }],
  };
  accept('other_conditions', { choice: 'save', members: [{ rowId: 'r1', conditions: [] }, { rowId: 'r2', conditions: ['asthma'] }] });
  state = { ...state, members: state.members.map(row => ({ ...row, insurerCheckAnsweredAt: ANSWERED })) };
  assert.equal(nextStep(state), 'ready');
  assert.deepEqual(seen, ['confirm_policy', 'confirm_people', 'declared_conditions', 'other_conditions']);
});

test('declared answers: every rule of contract 6.4 is a 400 SETUP_ANSWER_INVALID, the valid forms normalise (RM2.4 check 5)', () => {
  const state = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  const submit = (members, inputKind = 'tap', extra = {}) => checkSetupAnswer(state, { step: 'declared_conditions', ifMatch: setupRevision(state), inputKind, answers: { members }, ...extra });
  const base = rowId => ({ rowId, keptListed: rowId === 'r4' ? ['diabetes'] : [], added: ['none'] });
  const all = () => ['r1', 'r2', 'r3', 'r4'].map(base);
  const withRow = (rowId, change) => all().map(entry => (entry.rowId === rowId ? { ...entry, ...change } : entry));
  const ok = submit(all());
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.deepEqual(ok.answers.members.find(entry => entry.rowId === 'r4'), { rowId: 'r4', keptListed: ['diabetes'], added: ['none'], notSure: false });
  const invalid = [
    ['keptListed not a subset of listed', withRow('r4', { keptListed: ['asthma'] })],
    ['keptListed on a member with nothing listed', withRow('r1', { keptListed: ['diabetes'] })],
    ['keptListed missing', withRow('r4', { keptListed: undefined })],
    ['keptListed repeated', withRow('r4', { keptListed: ['diabetes', 'diabetes'] })],
    ['added empty', withRow('r1', { added: [] })],
    ['added missing', withRow('r1', { added: undefined })],
    ['none mixed', withRow('r1', { added: ['none', 'asthma'] })],
    ['added is a listed id', withRow('r4', { added: ['diabetes'] })],
    ['unknown chip', withRow('r1', { added: ['gout'] })],
    ['other without label', withRow('r1', { added: ['other'] })],
    ['label without other', withRow('r1', { otherLabel: 'Migraine' })],
    ['one-character label', withRow('r1', { added: ['other'], otherLabel: 'M' })],
    ['61-character label', withRow('r1', { added: ['other'], otherLabel: 'a'.repeat(61) })],
    ['notSure with none', withRow('r1', { notSure: true })],
    ['notSure not a boolean', withRow('r1', { added: ['asthma'], notSure: 'yes' })],
    ['unknown key', withRow('r1', { extra: 1 })],
    ['missing member', all().slice(1)],
    ['duplicate member', [...all().slice(1), base('r2')]],
    ['extra member', [...all(), base('r9')]],
  ];
  for (const [name, members] of invalid) {
    const result = submit(members, 'typed');
    assert.deepEqual([result.ok, result.code], [false, 'SETUP_ANSWER_INVALID'], name);
  }
  assert.equal(submit(withRow('r1', { added: ['other'], otherLabel: 'a'.repeat(60) }), 'typed').ok, true);
  assert.equal(submit(withRow('r1', { added: ['other'], otherLabel: 'aa' }), 'typed').ok, true);
  assert.equal(submit(withRow('r1', { added: ['asthma', 'thyroid'], notSure: true })).answers.members[0].notSure, true);
  // An untick of the listed chip is a valid answer: the machine only reports it, the service records the dispute.
  assert.deepEqual(submit(withRow('r4', { keptListed: [] })).answers.members[3].keptListed, []);
  // #751: a kept listed chip answers the row on its own; an empty `added` then means "nothing else". With nothing kept, a tap is still needed.
  const keptOnly = submit(withRow('r4', { added: [] }));
  assert.equal(keptOnly.ok, true, JSON.stringify(keptOnly));
  assert.deepEqual(keptOnly.answers.members[3], { rowId: 'r4', keptListed: ['diabetes'], added: [], notSure: false });
  assert.deepEqual([submit(withRow('r4', { keptListed: [], added: [] })).ok, submit(withRow('r4', { keptListed: [], added: [] })).code], [false, 'SETUP_ANSWER_INVALID'], 'unticked listing and no tap');
  assert.equal(submit(withRow('r4', { added: ['diabetes'] })).reason, 'added_is_listed', 'a listed named condition still cannot be added again');
});

test('declared answers: a printed condition outside the button list (stored as other) does not block a typed Other (#751)', () => {
  const declarations = [{ memberId: 'm-r4', conditionId: 'other', conditionLabel: 'Tolbin syndrome', key: 'other:tolbin syndrome', declaredToInsurer: null, listed: true, declarationId: 'listed:r4:other' }];
  const state = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })), declarations });
  const submit = members => checkSetupAnswer(state, { step: 'declared_conditions', ifMatch: setupRevision(state), inputKind: members.some(entry => entry.otherLabel) ? 'typed' : 'tap', answers: { members } });
  const rows = r4 => ['r1', 'r2', 'r3'].map(rowId => ({ rowId, keptListed: [], added: ['none'] })).concat([{ rowId: 'r4', ...r4 }]);
  const typedOther = submit(rows({ keptListed: ['other:tolbin syndrome'], added: ['other'], otherLabel: 'Fernitis' }));
  assert.equal(typedOther.ok, true, JSON.stringify(typedOther));
  assert.deepEqual(typedOther.answers.members[3], { rowId: 'r4', keptListed: ['other:tolbin syndrome'], added: ['other'], notSure: false, otherLabel: 'Fernitis' });
  assert.equal(submit(rows({ keptListed: ['other:tolbin syndrome'], added: [] })).ok, true, 'kept printed Other and nothing else');
  assert.equal(submit(rows({ keptListed: ['other:tolbin syndrome'], added: ['none'] })).ok, true, 'kept printed Other and None');
  assert.equal(submit(rows({ keptListed: [], added: [] })).reason, 'conditions_invalid', 'unticked and no tap');
});

test('declared answers: ifMatch must be an integer (split from the rule table)', () => {
  const state = household({ members: household().members.map(row => ({ ...row, conditionsAnsweredAt: null })) });
  const submit = (members, inputKind = 'tap', extra = {}) => checkSetupAnswer(state, { step: 'declared_conditions', ifMatch: setupRevision(state), inputKind, answers: { members }, ...extra });
  const all = () => ['r1', 'r2', 'r3', 'r4'].map(rowId => ({ rowId, keptListed: rowId === 'r4' ? ['diabetes'] : [], added: ['none'] }));
  // ifMatch must be an integer.
  assert.equal(submit(all(), 'tap', { ifMatch: '3' }).code, 'SETUP_ANSWER_INVALID');
});

test('other answers: skip or save with every offered member; empty conditions allowed; typed only with other (RM2.4 check 6)', () => {
  const state = household({ otherConditionsEnabled: true });
  const submit = (answers, inputKind = 'tap') => checkSetupAnswer(state, { step: 'other_conditions', ifMatch: setupRevision(state), inputKind, answers });
  const rows = conditions => ['r1', 'r2', 'r3', 'r4'].map(rowId => ({ rowId, conditions }));
  assert.deepEqual(submit({ choice: 'skip' }).answers, { choice: 'skip', members: [] });
  assert.equal(submit({ choice: 'skip', members: [] }).code, 'SETUP_ANSWER_INVALID');
  assert.equal(submit({ choice: 'save', members: rows([]) }).ok, true, 'empty conditions are a valid save');
  assert.equal(submit({ choice: 'save', members: rows(['asthma', 'kidney']) }).ok, true);
  for (const bad of [undefined, 'later', 'SAVE', null]) assert.equal(submit({ choice: bad }).code, 'SETUP_ANSWER_INVALID', String(bad));
  assert.equal(submit({ choice: 'save', members: rows([]).slice(1) }).code, 'SETUP_ANSWER_INVALID', 'coversExactly: missing');
  assert.equal(submit({ choice: 'save', members: [...rows([]), { rowId: 'r1', conditions: [] }] }).code, 'SETUP_ANSWER_INVALID', 'coversExactly: duplicate');
  assert.equal(submit({ choice: 'save', members: [...rows([]), { rowId: 'r9', conditions: [] }] }).code, 'SETUP_ANSWER_INVALID', 'coversExactly: extra');
  assert.equal(submit({ choice: 'save', members: rows(['none']) }).code, 'SETUP_ANSWER_INVALID', 'none is not a step-5 chip');
  assert.equal(submit({ choice: 'save', members: rows(['asthma', 'asthma']) }).code, 'SETUP_ANSWER_INVALID');
  const typed = members => submit({ choice: 'save', members }, 'typed');
  assert.equal(typed(rows([]).map(entry => (entry.rowId === 'r1' ? { rowId: 'r1', conditions: ['other'], otherLabel: 'Migraine' } : entry))).ok, true);
  assert.equal(typed(rows([]).map(entry => (entry.rowId === 'r1' ? { rowId: 'r1', conditions: ['other'] } : entry))).code, 'SETUP_ANSWER_INVALID');
  assert.equal(typed(rows([]).map(entry => (entry.rowId === 'r1' ? { ...entry, otherLabel: 'Migraine' } : entry))).code, 'SETUP_ANSWER_INVALID');
  // A tap step that carries typed text, and a typed answer without any, are both refused.
  assert.equal(submit({ choice: 'save', members: rows([]).map(entry => (entry.rowId === 'r1' ? { rowId: 'r1', conditions: ['other'], otherLabel: 'Migraine' } : entry)) }).code, 'SETUP_ANSWER_INVALID');
  assert.equal(submit({ choice: 'skip' }, 'typed').code, 'SETUP_ANSWER_INVALID');
  // With the flag off the step is not current: a POST for it is a step error, never an answer.
  const off = household();
  assert.equal(checkSetupAnswer(off, { step: 'other_conditions', ifMatch: setupRevision(off), inputKind: 'tap', answers: { choice: 'skip' } }).code, 'SETUP_STEP_INVALID');
});

test('listed disputes render as a note on the ready line, never as a plain condition', () => {
  const state = household({ declarations: household().declarations.map(item => (item.listed ? { ...item, disputedListed: true } : item)) });
  const view = describeStep(state);
  const sunita = view.summary.lines.find(line => line.startsWith('Mother (Sunita Verma)'));
  assert.equal(sunita, `Mother (Sunita Verma): Diabetes Mellitus${SETUP_WORDING.ready.listedDisputedSuffix}`);
  assert.equal(describeStep(household()).summary.lines.find(line => line.startsWith('Mother')), 'Mother (Sunita Verma): Diabetes Mellitus');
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

// ---- I504: one chip per printed unknown condition, keyed answers, reopened step ----
const listedItem = (memberId, key, label, extra = {}) => ({ memberId, conditionId: key.startsWith('other:') ? 'other' : key, key, conditionLabel: label, declaredToInsurer: null, listed: true, declarationId: `listed:r1:${key}`, ...extra });
const unansweredAnita = (declarations, extra = {}) => ({
  profileConfirmed: true, members: [member('r1', 'Anita Rao', 'self', extra)], declarations,
});
const keyedAnswer = (state, keptListed, added = ['none']) => checkSetupAnswer(state, { step: 'declared_conditions', answers: { members: [{ rowId: 'r1', keptListed, added }] }, inputKind: 'tap', ifMatch: setupRevision(state) });

test('I504 E19 E20 two unknown listed conditions are two keyed chips with their printed labels, ticked by default', () => {
  const state = unansweredAnita([
    listedItem('m-r1', 'diabetes', 'Diabetes Mellitus', { conditionLabel: undefined }),
    listedItem('m-r1', 'other:glimmerosis', 'Glimmerosis'),
    listedItem('m-r1', 'other:zarvox syndrome', 'Zarvox Syndrome'),
  ]);
  const [item] = describeStep(state).items;
  assert.deepEqual(item.listed.map(chip => [chip.key, chip.conditionId, chip.label, chip.kept]), [
    ['diabetes', 'diabetes', 'Diabetes', true], ['other:glimmerosis', 'other', 'Glimmerosis', true], ['other:zarvox syndrome', 'other', 'Zarvox Syndrome', true],
  ]);
});

test('I504 E21 E22 keptListed names chips by key; a made-up, truncated or empty key is refused', () => {
  const state = unansweredAnita([listedItem('m-r1', 'other:glimmerosis', 'Glimmerosis'), listedItem('m-r1', 'other:zarvox syndrome', 'Zarvox Syndrome')]);
  const ok = keyedAnswer(state, ['other:glimmerosis']);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.answers.members[0].keptListed, ['other:glimmerosis']);
  for (const bad of [['other:Glim'], ['other:'], ['other'], ['other:fernitis'], ['diabetes']]) {
    const refused = keyedAnswer(state, bad);
    assert.equal(refused.ok, false, bad.join());
    assert.equal(refused.reason, 'kept_listed_invalid', bad.join());
  }
});

test('I504 a chip with no key (older state) falls back to its condition id, and a disputed chip shows kept false', () => {
  const state = unansweredAnita([{ memberId: 'm-r1', conditionId: 'diabetes', declaredToInsurer: null, listed: true, declarationId: 'listed:r1:diabetes', disputedListed: true }]);
  const [chip] = describeStep(state).items[0].listed;
  assert.deepEqual([chip.key, chip.kept], ['diabetes', false]);
  assert.equal(keyedAnswer(state, ['diabetes']).ok, true);
});

test('I504 E29 a reopened row shows what the person already declared, read-only, and offers no chip for it again', () => {
  const state = unansweredAnita([
    listedItem('m-r1', 'other:glimmerosis', 'Glimmerosis', { disputedListed: true }),
    { memberId: 'm-r1', conditionId: 'asthma', declaredToInsurer: true, listed: false, declarationId: 'd-1' },
  ]);
  const [item] = describeStep(state).items;
  assert.deepEqual(item.alreadyTold, [{ conditionId: 'asthma', label: 'Asthma' }]);
  assert.equal(item.alreadyToldLabel, SETUP_WORDING.declared_conditions.alreadyToldLabel);
  assert.equal(item.buttons.some(button => button.value === 'asthma'), false);
  assert.equal(item.buttons.some(button => button.value === 'diabetes'), true);
  assert.equal(item.listed[0].kept, false);
  const plain = describeStep(unansweredAnita([])).items[0];
  assert.equal('alreadyTold' in plain, false);
  assert.equal('listedDetail' in plain, false);
});

test('I504 setupRevision never falls back when an answered row is reopened', () => {
  const answered = { profileConfirmed: true, members: [member('r1', 'Anita Rao', 'self', { conditionsAnsweredAt: ANSWERED, revision: 5 })], declarations: [] };
  const reopened = { ...answered, members: [{ ...answered.members[0], conditionsAnsweredAt: null, revision: 6 }] };
  // Clearing an answer alone would lower the count by one; the row revision (+1) makes the reopen land on the same value, never below it.
  // The strictly growing revision a client sends back is the stored one (see the route test).
  assert.ok(setupRevision(reopened) >= setupRevision(answered));
  assert.equal(setupRevision({ ...reopened, members: [{ ...reopened.members[0], revision: undefined }] }) < setupRevision(answered), true);
  assert.equal(nextStep(reopened), 'declared_conditions');
});

test('I504 annexure detail rides on the member item and is never a chip', () => {
  const state = unansweredAnita([listedItem('m-r1', 'other:glimmerosis', 'Glimmerosis')], { listedDetails: [{ code: 'M25.9', text: 'Joint disorder, unspecified' }] });
  const [item] = describeStep(state).items;
  assert.deepEqual(item.listedDetail, [{ code: 'M25.9', text: 'Joint disorder, unspecified' }]);
  assert.equal(item.listed.length, 1);
});

test('I504 E31 disputes keep known ids and per-item other keys, drop anything else, and a legacy bare other still covers every unknown label', () => {
  const written = encodeDisputes(['other:zarvox syndrome', 'diabetes', 'other:Glim', 'other:', 'made_up', 'diabetes']);
  assert.equal(written.value.text, 'diabetes,other:zarvox syndrome');
  assert.deepEqual([...disputedIdsOf({ value: written })], ['diabetes', 'other:zarvox syndrome']);
  assert.equal(encodeDisputes([]).value.text, 'none');
  const keyed = new Set(['other:zarvox syndrome']);
  assert.equal(isDisputedLabel('Zarvox Syndrome', keyed), true);
  assert.equal(isDisputedLabel('Glimmerosis', keyed), false);
  assert.equal(isDisputedLabel('Diabetes Mellitus', keyed), false);
  const legacy = new Set(['other']);
  assert.equal(isDisputedLabel('Glimmerosis', legacy), true);
  assert.equal(isDisputedLabel('Diabetes Mellitus', legacy), false);
  assert.equal(isDisputedLabel('Diabetes Mellitus', new Set(['diabetes'])), true);
});
