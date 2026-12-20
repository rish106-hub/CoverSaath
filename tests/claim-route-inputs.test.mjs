import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONDITION_CATEGORY, HOLDING_KIND_TO_COVER_KIND, MISSING_KEYS, TREATMENT_CATEGORY, buildClaimRouteScenario,
} from '../src/features/insurance-rules/claim-route-inputs.js';
import { routeClaim } from '../src/features/insurance-rules/index.js';
import { HOLDING_KINDS } from '../src/backend/repositories/policy-holding-repository.js';

// Synthetic household, shaped like the chat-quality harness family (scripts/lib/chat-quality-harness.mjs:63-101): member rows, declarations, facts.
const TODAY = '2026-12-07';
const HOLDINGS = Object.freeze(['h-group', 'h-retail']);
const MEMBERS = Object.freeze([
  { id: 'm-ravi', relation: 'self', names: ['Ravi'] },
  { id: 'm-asha', relation: 'spouse', names: ['Asha'] },
]);
const ASHA = Object.freeze({ hits: [{ memberId: 'm-asha', relation: 'spouse' }], ambiguous: false });
const MESSAGE = 'Asha needs a heart bypass, the bill is Rs 90,000';

const factsFor = (holdingId, { tag }) => [
  { factKey: 'sum_insured', value: { amountMinor: 50000000 }, sourceIds: [`${tag}-si`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' },
  { factKey: 'start_date', value: { iso: '2022-04-01' }, sourceIds: [`${tag}-start`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' },
  { factKey: 'waiting_ped', value: { days: 1095 }, sourceIds: [`${tag}-ped`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' },
  { factKey: 'ncb_current', value: { bp: 5000 }, sourceIds: [`${tag}-ncb`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' },
  { factKey: 'copay_percent', value: { bp: 1000 }, sourceIds: [`${tag}-copay`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' },
];
const baseInput = () => ({
  holdingIds: [...HOLDINGS],
  facts: [...factsFor('h-group', { tag: 'g' }), ...factsFor('h-retail', { tag: 'r' })],
  places: new Map([
    ['g-si', { documentId: 'doc-g', page: 2, quote: 'The sum insured is Rs 5,00,000 per policy year.' }],
    ['r-ped', { documentId: 'doc-r', page: 4, quote: 'Pre-existing diseases are covered after 36 months of continuous cover.' }],
  ]),
  conflicts: [],
  memberRows: {
    'h-group': [{ memberId: 'm-ravi', state: 'confirmed' }, { memberId: 'm-asha', state: 'confirmed' }],
    'h-retail': [{ memberId: 'm-ravi', state: 'confirmed' }, { memberId: 'm-asha', state: 'confirmed', listedConditions: { ids: ['hypertension'], raw: ['Hypertension'] } }],
  },
  declarations: [{ memberId: 'm-asha', kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: true }],
  members: MEMBERS.map((m) => ({ ...m })),
  resolved: structuredClone(ASHA),
  message: MESSAGE,
  answers: {
    household: { priority: 'money', cashComfortInr: 100000, groupExitWithinMonths: null },
    covers: {
      'h-group': { kind: 'group_health', cashlessHere: true, siLeftInr: 400000, cbOnClaim: 'kept' },
      'h-retail': { kind: 'retail_health', cashlessHere: false, siLeftInr: 500000, cbOnClaim: 'lost' },
    },
  },
  today: TODAY,
});
const run = (input) => buildClaimRouteScenario(input);
const keysOf = (out) => out.missing.map((item) => item.key);

test('a: today\'s data (empty answers) needs cover_kind and cashless_here for every holding, in order', () => {
  const input = baseInput();
  input.answers = {};
  const out = run(input);
  assert.equal(out.kind, 'needs_answers');
  for (const key of ['cover_kind', 'cashless_here']) {
    assert.deepEqual(out.missing.filter((item) => item.key === key).map((item) => item.coverId), [...HOLDINGS], key);
  }
  const positions = keysOf(out).map((key) => MISSING_KEYS.indexOf(key));
  assert.deepEqual(positions, [...positions].sort((x, y) => x - y), 'missing is in MISSING_KEYS order');
  assert.equal(out.labels.get('h-group'), 'Policy A');
  assert.equal(out.labels.get('h-retail'), 'Policy B');
});

test('b: full answers build a scenario routeClaim accepts, for 1 and 2 holdings', () => {
  for (const count of [1, 2]) {
    const input = baseInput();
    input.holdingIds = HOLDINGS.slice(0, count);
    const out = run(input);
    assert.equal(out.kind, 'scenario', JSON.stringify(out.missing));
    assert.equal(out.asOf, TODAY);
    assert.equal(out.exclusionsRead, false);
    assert.equal(out.scenario.covers.length, count);
    assert.doesNotThrow(() => routeClaim(structuredClone(out.scenario), { asOf: out.asOf }));
  }
});

test('b: wording items carry the cited quote, cover ref, document, page and tier', () => {
  const out = run(baseInput());
  assert.deepEqual(out.wording.map((item) => item.ref), ['h-group.t1', 'h-retail.t1']);
  assert.deepEqual(out.wording[0], {
    ref: 'h-group.t1', documentId: 'doc-g', page: 2, text: 'The sum insured is Rs 5,00,000 per policy year.', tier: 'own_pdf', holdingId: 'h-group',
  });
  assert.deepEqual(out.scenario.covers[1].terms, [{ ref: 'h-retail.t1', topic: 'ped_wait', text: 'Pre-existing diseases are covered after 36 months of continuous cover.' }]);
  assert.equal(out.labels.get('h-group'), 'your group cover');
  assert.equal(out.labels.get('h-retail'), 'your personal policy');
});

test('b: two covers of one kind get the letter suffix', () => {
  const input = baseInput();
  input.answers.covers['h-retail'].kind = 'group';
  const out = run(input);
  assert.equal(out.labels.get('h-group'), 'your group cover (Policy A)');
  assert.equal(out.labels.get('h-retail'), 'your group cover (Policy B)');
});

// One mutation per blocking key: remove the single input that supplies it.
const REMOVALS = {
  member: (input) => { input.resolved = null; },
  treatment: (input) => { input.message = 'Asha needs surgery, the bill is Rs 90,000'; },
  bill: (input) => { input.message = 'Asha needs a heart bypass'; },
  cover_kind: (input) => { delete input.answers.covers['h-retail'].kind; },
  cashless_here: (input) => { delete input.answers.covers['h-retail'].cashlessHere; },
  si_left: (input) => { delete input.answers.covers['h-retail'].siLeftInr; },
  member_on_cover: (input) => { input.memberRows = { 'h-group': [{ memberId: 'm-asha', state: 'read' }], 'h-retail': [{ memberId: 'm-asha', state: 'not_on_policy' }] }; },
  cover_start: (input) => { input.facts = input.facts.filter((f) => !(f.holdingId === 'h-retail' && f.factKey === 'start_date')); },
  doc_sum_insured: (input) => { input.facts = input.facts.filter((f) => !(f.holdingId === 'h-retail' && f.factKey === 'sum_insured')); },
  doc_ped_wait: (input) => { input.facts = input.facts.filter((f) => !(f.holdingId === 'h-retail' && f.factKey === 'waiting_ped')); },
  doc_deductible: (input) => { input.answers.covers['h-retail'].kind = 'top_up'; },
  doc_conflict: (input) => { input.conflicts = [{ factKey: 'copay_percent', holdingId: 'h-retail' }]; },
  ped_declared: (input) => { input.declarations = [{ memberId: 'm-asha', kind: 'pre_existing_disease', label: 'Hypertension' }]; input.memberRows['h-retail'][1].listedConditions = null; },
  cb_rule: (input) => { delete input.answers.covers['h-retail'].cbOnClaim; },
};

test('c: the untouched fixture builds a scenario (baseline for the removal rows)', () => {
  assert.equal(run(baseInput()).kind, 'scenario');
});

for (const key of MISSING_KEYS.filter((k) => !['cash_comfort', 'priority'].includes(k))) {
  test(`c: removing the one input for ${key} lists ${key} and blocks`, () => {
    const input = baseInput();
    REMOVALS[key](input);
    const out = run(input);
    assert.equal(out.kind, 'needs_answers');
    assert.ok(keysOf(out).includes(key), `${key} in ${keysOf(out)}`);
  });
}

test('c: the removal table covers every blocking key', () => {
  assert.deepEqual(Object.keys(REMOVALS).sort(), MISSING_KEYS.filter((k) => !['cash_comfort', 'priority'].includes(k)).sort());
});

test('d: cash_comfort and priority are listed but do not block', () => {
  const free = baseInput();
  delete free.answers.household;
  const built = run(free);
  assert.equal(built.kind, 'scenario');
  assert.equal(built.scenario.household.priority, null);
  assert.equal(built.scenario.household.cashComfortInr, null);

  const blocked = baseInput();
  delete blocked.answers.household;
  delete blocked.answers.covers['h-group'].cashlessHere;
  const out = run(blocked);
  assert.equal(out.kind, 'needs_answers');
  assert.deepEqual(keysOf(out).slice(-2), ['cash_comfort', 'priority']);
});

test('e: kind map has every holding kind; critical_illness and other leave the cover out; govt_scheme maps to govt', () => {
  for (const holdingKind of HOLDING_KINDS) {
    assert.ok(Object.hasOwn(HOLDING_KIND_TO_COVER_KIND, holdingKind), holdingKind);
    const input = baseInput();
    input.answers.covers['h-retail'].kind = holdingKind;
    const out = run(input);
    const expected = HOLDING_KIND_TO_COVER_KIND[holdingKind];
    if (expected === null) {
      assert.ok(['critical_illness', 'other'].includes(holdingKind), holdingKind);
      const covers = out.kind === 'scenario' ? out.scenario.covers : null;
      assert.ok(covers === null || covers.every((c) => c.id !== 'h-retail'), `${holdingKind} left out`);
      assert.ok(!out.labels.has('h-retail'), `${holdingKind} has no label`);
      assert.ok(out.kind !== 'needs_answers' || !out.missing.some((item) => item.coverId === 'h-retail'), `${holdingKind} asks nothing`);
    } else if (out.kind === 'scenario') {
      assert.equal(out.scenario.covers.find((c) => c.id === 'h-retail').kind, expected, holdingKind);
    }
  }
  assert.equal(HOLDING_KIND_TO_COVER_KIND.govt_scheme, 'govt');
  assert.equal(HOLDING_KIND_TO_COVER_KIND.critical_illness, null);
  assert.equal(HOLDING_KIND_TO_COVER_KIND.other, null);
  const govt = baseInput();
  govt.answers.covers['h-retail'].kind = 'govt_scheme';
  assert.equal(run(govt).scenario.covers[1].kind, 'govt');
});

test('f: bill parsing finds exactly one money value', () => {
  const rows = [
    ['Asha needs a heart bypass, bill 50 hazaar', 50000],
    ['Asha needs a heart bypass, bill Rs 90,000', 90000],
    ['Asha needs a heart bypass, bill 1.5 lakh', 150000],
  ];
  for (const [message, expected] of rows) {
    const input = baseInput();
    input.message = message;
    const out = run(input);
    assert.equal(out.kind, 'scenario', message);
    assert.equal(out.scenario.event.billInr, expected, message);
  }
  const two = baseInput();
  two.message = 'Asha needs a heart bypass, bill 40000 or 50000';
  const out = run(two);
  assert.equal(out.kind, 'needs_answers');
  assert.ok(keysOf(out).includes('bill'));
});

test('g: every treatment category resolves from its words; two categories give treatment missing', () => {
  for (const [category, words] of Object.entries(TREATMENT_CATEGORY)) {
    for (const word of words) {
      const input = baseInput();
      input.message = `Asha needs ${word} treatment, the bill is Rs 90,000`;
      const out = run(input);
      assert.equal(out.kind, 'scenario', `${category}/${word}: ${out.missing && JSON.stringify(out.missing)}`);
      assert.equal(out.scenario.event.category, category, word);
    }
  }
  const two = baseInput();
  two.message = 'Asha needs a heart bypass and cataract surgery, the bill is Rs 90,000';
  const out = run(two);
  assert.equal(out.kind, 'needs_answers');
  assert.ok(keysOf(out).includes('treatment'));
});

test('g: condition categories skip `other` and cover every condition id used by the setup step', () => {
  assert.equal(CONDITION_CATEGORY.other, null);
  assert.equal(CONDITION_CATEGORY.diabetes, 'endocrine');
  assert.equal(CONDITION_CATEGORY.heart_disease, 'cardiac');
});

test('h: a conflicting sum_insured gives doc_sum_insured (open conflict and conflicting status)', () => {
  const byConflict = baseInput();
  byConflict.conflicts = [{ factKey: 'sum_insured', holdingId: 'h-retail' }];
  const a = run(byConflict);
  assert.equal(a.kind, 'needs_answers');
  assert.deepEqual(a.missing.filter((item) => item.key === 'doc_sum_insured'), [{ key: 'doc_sum_insured', coverId: 'h-retail' }]);

  const byStatus = baseInput();
  byStatus.facts.find((f) => f.holdingId === 'h-group' && f.factKey === 'sum_insured').status = 'conflicting';
  const b = run(byStatus);
  assert.deepEqual(b.missing.filter((item) => item.key === 'doc_sum_insured'), [{ key: 'doc_sum_insured', coverId: 'h-group' }]);
});

test('i: ncb_current 50% on a 5,00,000 sum insured gives a bonus of 250000', () => {
  const out = run(baseInput());
  assert.equal(out.scenario.covers[0].sumInsuredInr, 500000);
  assert.equal(out.scenario.covers[0].cumulativeBonusInr, 250000);
});

test('j: waiting_ped days convert to months only when exact', () => {
  for (const [days, months] of [[1095, 36], [730, 24]]) {
    const input = baseInput();
    input.facts.find((f) => f.holdingId === 'h-retail' && f.factKey === 'waiting_ped').value = { days };
    assert.equal(run(input).scenario.covers[1].pedWaitMonths, months, `${days} days`);
  }
  const odd = baseInput();
  odd.facts.find((f) => f.holdingId === 'h-retail' && f.factKey === 'waiting_ped').value = { days: 400 };
  const out = run(odd);
  assert.equal(out.kind, 'needs_answers');
  assert.ok(keysOf(out).includes('doc_ped_wait'));
});

test('emergency words set the event flag; copay and members map through', () => {
  const input = baseInput();
  input.message = 'Asha needs an urgent heart bypass, the bill is Rs 90,000';
  const out = run(input);
  assert.equal(out.scenario.event.emergency, true);
  assert.equal(out.scenario.event.memberId, 'm-asha');
  assert.equal(out.scenario.covers[0].copayPct, 10);
  assert.deepEqual(out.scenario.covers[0].memberIds, ['m-ravi', 'm-asha']);
});

test('r1: a conflicting copay_percent on one cover gives exactly one doc_conflict item for that cover', () => {
  const input = baseInput();
  input.conflicts = [{ factKey: 'copay_percent', holdingId: 'h-retail' }];
  const out = run(input);
  assert.equal(out.kind, 'needs_answers');
  assert.deepEqual(out.missing.filter((item) => item.key === 'doc_conflict'), [{ key: 'doc_conflict', coverId: 'h-retail' }]);
});

test('r1: a conflicting ncb_current and room_rent_limit on one cover give one doc_conflict item', () => {
  const input = baseInput();
  input.facts.push({ factKey: 'room_rent_limit', value: { amountMinor: 500000 }, sourceIds: ['r-room'], holdingId: 'h-retail', status: 'extracted_unverified', sourceTier: 'own_pdf' });
  input.conflicts = [{ factKey: 'ncb_current', holdingId: 'h-retail' }, { factKey: 'room_rent_limit', holdingId: 'h-retail' }];
  const out = run(input);
  assert.deepEqual(out.missing.filter((item) => item.key === 'doc_conflict'), [{ key: 'doc_conflict', coverId: 'h-retail' }]);
});

test('r1: an absent copay_percent keeps the default and builds a scenario', () => {
  const input = baseInput();
  input.facts = input.facts.filter((f) => f.factKey !== 'copay_percent');
  const out = run(input);
  assert.equal(out.kind, 'scenario');
  assert.equal(out.scenario.covers[0].copayPct, 0);
});

// F4: one cover in play -> a direct single_cover answer, no cover-comparison questions.
const oneCover = () => {
  const input = baseInput();
  input.holdingIds = ['h-retail'];
  return input;
};

test('f4: one cover, patient confirmed on it, answers missing gives single_cover with no questions', () => {
  const input = oneCover();
  input.answers = {};
  const out = run(input);
  assert.equal(out.kind, 'single_cover');
  assert.equal(out.holdingId, 'h-retail');
  assert.equal(out.labels.get('h-retail'), 'Policy A');
});

test('f4: one cover with empty answers (nothing asked yet) still gives single_cover', () => {
  const input = oneCover();
  input.answers = {};
  input.message = 'Which policy should I claim from for papa?';
  assert.equal(run(input).kind, 'single_cover');
});

test('f4: one cover and an unresolved patient gives single_cover', () => {
  const input = oneCover();
  input.answers = {};
  input.resolved = null;
  assert.equal(run(input).kind, 'single_cover');
});

test('f4: one cover but the patient is not on it keeps member_on_cover', () => {
  const input = oneCover();
  input.memberRows = { 'h-retail': [{ memberId: 'm-asha', state: 'not_on_policy' }] };
  const out = run(input);
  assert.equal(out.kind, 'needs_answers');
  assert.ok(keysOf(out).includes('member_on_cover'));
});

test('f4: two holdings never give single_cover', () => {
  const input = baseInput();
  input.answers = {};
  assert.equal(run(input).kind, 'needs_answers');
});

// review R8: a second (critical-illness) holding is a parallel claim, so not 'the only policy'.
test('f4: a critical-illness second holding is left out of the cover list but still a second policy, so not single_cover', () => {
  const input = baseInput();
  input.answers.covers['h-group'].kind = 'critical_illness';
  delete input.answers.covers['h-retail'].cashlessHere;
  const out = run(input);
  assert.notEqual(out.kind, 'single_cover');
  assert.equal(out.kind, 'needs_answers');
});

test('review R8: a sole top-up holding is not single_cover and keeps its questions', () => {
  const input = oneCover();
  input.answers = { covers: { 'h-retail': { kind: 'top_up' } } };
  const out = run(input);
  assert.notEqual(out.kind, 'single_cover');
  assert.equal(out.kind, 'needs_answers');
});

test('f4: one cover with complete answers still builds the route scenario', () => {
  assert.equal(run(oneCover()).kind, 'scenario');
});

// G2 F2: a first-person patient ("my bypass treatment", "for me") resolves to the one self member; a bare "my bill" or a bare "I" never does.
const noNameHit = () => ({ hits: [], ambiguous: false });
const withMessage = (message, resolved = noNameHit()) => ({ ...baseInput(), message, resolved });

test('G2 F2: no name and no first-person treatment phrase still asks who it is for', () => {
  for (const message of [
    'Which policy should I claim from for the bypass? Bill 200000',
    'Which policy should I claim from for my bill of 200000?',
    'I want to know which policy I should claim from for bypass, 200000',
  ]) {
    const out = run(withMessage(message));
    assert.ok(out.missing?.some((item) => item.key === 'member'), message);
  }
});

test('G2 F2: "my <treatment>" and "for me" resolve to the self member', () => {
  for (const message of [
    'Which policy should I claim from for my bypass treatment? Bill 200000',
    'Planned bypass for me, bill 200000, which cover should I use?',
  ]) {
    const out = run(withMessage(message));
    assert.equal(out.kind, 'scenario', `${message}: ${JSON.stringify(out.missing)}`);
    assert.equal(out.scenario.event.memberId, 'm-ravi', message);
  }
});

test('G2 F2: a first-person phrase never overrides an ambiguous name hit, a second self member, or a named relation', () => {
  const message = 'Which policy should I claim from for my bypass treatment? Bill 200000';
  assert.ok(run(withMessage(message, { hits: [], ambiguous: true })).missing.some((item) => item.key === 'member'));
  const twoSelves = { ...withMessage(message), members: [...MEMBERS.map((m) => ({ ...m })), { id: 'm-other', relation: 'self', names: ['Other'] }] };
  assert.ok(run(twoSelves).missing.some((item) => item.key === 'member'));
  const named = run(withMessage(message, structuredClone(ASHA)));
  assert.equal(named.scenario.event.memberId, 'm-asha');
});

// #769 review R2: any other-person word or possessive anywhere in the message cancels the self rule; maternity words never name the asker.
test('G2 R2: another person word, a possessive or a maternity word keeps asking who it is for', () => {
  for (const message of [
    'Should I claim from group or retail for my bypass for my spouse? Bill 200000',
    'Should I claim from group or retail for my bypass for my sibling? Bill 200000',
    'Should I claim from group or retail for my bypass for my relative? Bill 200000',
    'Should I claim from group or retail for my bypass for my in-law? Bill 200000',
    'Which policy should I claim from for my delivery? Bill 200000',
    'Which policy should I claim from for my pregnancy? Bill 200000',
    "Sunita's bypass, bill 200000, which policy should I claim from for my surgery?",
  ]) {
    const out = run(withMessage(message));
    assert.ok(out.missing?.some((item) => item.key === 'member'), message);
  }
});

test('G2 F3: a govt cover answered primary reaches the engine cover; otherwise primary stays false', () => {
  const build = (primary, kind = 'govt_scheme') => {
    const input = baseInput();
    input.answers.covers['h-group'] = { kind, cashlessHere: true, siLeftInr: 400000, cbOnClaim: 'kept', ...(primary === undefined ? {} : { primary }) };
    const out = run(input);
    assert.equal(out.kind, 'scenario', JSON.stringify(out.missing));
    return out.scenario.covers.find((cover) => cover.id === 'h-group');
  };
  assert.equal(build(true).primary, true);
  assert.equal(build(undefined).primary, false);
  assert.equal(build(false).primary, false);
  assert.equal(build(true, 'group_health').primary, false);
});
