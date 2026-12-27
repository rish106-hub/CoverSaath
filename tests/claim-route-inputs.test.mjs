import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONDITION_CATEGORY, HOLDING_KIND_TO_COVER_KIND, MISSING_KEYS, TREATMENT_CATEGORY, buildClaimRouteScenario,
} from '../src/features/insurance-rules/claim-route-inputs.js';
import { routeClaim } from '../src/features/insurance-rules/index.js';
import { isClaimRouteQuestion } from '../src/features/insurance-rules/claim-route-question.js';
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
    'h-group': [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: '2022-04-01' }, { memberId: 'm-asha', state: 'confirmed', insuredSince: '2022-04-01' }],
    'h-retail': [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: '2022-04-01' }, { memberId: 'm-asha', state: 'confirmed', insuredSince: '2022-04-01', listedConditions: { ids: ['hypertension'], raw: ['Hypertension'] } }],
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

// Fills the limits the base fixture leaves unread, for rows whose subject is the wording list itself.
const withEveryLimitRead = (input) => {
  for (const holdingId of HOLDINGS) {
    for (const [factKey, amountMinor] of [['room_rent_limit', 500000], ['sub_limit', 10000000], ['deductible', 0]]) {
      input.facts.push({ factKey, value: { amountMinor }, sourceIds: [`${holdingId}-${factKey}`], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' });
    }
    input.places.set(`${holdingId}-deductible`, { documentId: 'doc-x', page: 3, quote: 'Deductible: Rs 0' });
  }
  return input;
};

test('b: wording items carry the cited quote, cover ref, document, page and tier', () => {
  const out = run(withEveryLimitRead(baseInput()));
  // Each cover's printed term, then its two read caps (no stored quote, so no ref).
  assert.deepEqual(out.wording.filter((item) => !item.amountRows).map((item) => [item.holdingId, item.ref, item.cap?.kind, item.cap?.state, item.cap?.amountInr]), [
    ['h-group', 'h-group.t1', undefined, undefined, undefined], ['h-group', null, 'room', 'unknown', 5000], ['h-group', null, 'sub_limit', 'unknown', 100000],
    ['h-retail', 'h-retail.t1', undefined, undefined, undefined], ['h-retail', null, 'room', 'unknown', 5000], ['h-retail', null, 'sub_limit', 'unknown', 100000],
  ]);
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
  doc_maternity_wait: (input) => { input.message = 'Asha needs a caesarean delivery, the bill is Rs 90,000'; },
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
      // A maternity claim is not routed until each cover's maternity wait has been read.
      if (category === 'maternity') for (const holdingId of HOLDINGS) input.facts.push({ factKey: 'waiting_maternity', value: { days: 0 }, sourceIds: ['mat'], holdingId, status: 'extracted_unverified' });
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
  assert.ok(out.wording.some((entry) => entry.unread === 'copay' && entry.holdingId === 'h-group' && entry.ref === null));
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
  input.message = 'Which policy should I claim from for my wife?';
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
  // Was: the scenario of the named person. Now, lead ruling 2026-12-26 (#844): "my bypass" beside another person's name may mean either, so it is asked.
  const named = run(withMessage(message, structuredClone(ASHA)));
  assert.equal(named.kind, 'needs_answers');
  assert.deepEqual(named.missing.map((item) => item.key), ['member']);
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

// ---- unread limits are named, never treated as "none" (#839) ----
const unreadOf = (out, holdingId = 'h-retail') => out.wording.filter((entry) => entry.unread && entry.holdingId === holdingId).map((entry) => entry.unread);
const withFact = (factKey, value, { quote = null, ...extra } = {}) => {
  const input = baseInput();
  input.facts = input.facts.filter((f) => !(f.holdingId === 'h-retail' && f.factKey === factKey));
  input.facts.push({ factKey, value, sourceIds: [`x-${factKey}`], holdingId: 'h-retail', status: 'extracted_unverified', sourceTier: 'own_pdf', ...extra });
  if (quote !== null) input.places.set(`x-${factKey}`, { documentId: 'doc-r', page: 5, quote });
  return input;
};
const ZERO_ITEMS = Object.freeze([['copay', 'copay_percent', { bp: 0 }], ['deductible', 'deductible', { amountMinor: 0 }], ['bonus', 'ncb_current', { bp: 0 }]]);

test('unread: items follow the cover facts and leave the scenario values as before', () => {
  const input = baseInput();
  input.facts = input.facts.filter((f) => !['copay_percent', 'ncb_current'].includes(f.factKey));
  const out = run(input);
  assert.deepEqual(unreadOf(out), ['copay', 'room', 'sub_limit', 'deductible', 'bonus']);
  assert.deepEqual(unreadOf(out, 'h-group'), ['copay', 'room', 'sub_limit', 'deductible'], 'a group cover carries no bonus item');
  const cover = out.scenario.covers.find((c) => c.id === 'h-retail');
  assert.deepEqual([cover.copayPct, cover.roomCapInrPerDay, cover.deductibleInr, cover.cumulativeBonusInr], [0, null, 0, 0]);
});

test('unread: a zero counts as read only when the quote prints it after its label', () => {
  const printed = [
    ['copay', 'Co-pay: 0%'], ['copay', 'Copayment Rs. 0.00'], ['copay', 'co payment ₹0'],
    ['deductible', 'Deductible: Rs 0/-'], ['deductible', 'Excess INR 0'], ['bonus', 'No-claim bonus: 0%'], ['bonus', 'NCB 0%'],
  ];
  const notPrinted = [
    ['copay', 'Co-pay: Nil'], ['copay', 'Co-pay NA'], ['copay', 'Co-pay | 0'], ['copay', 'Co-pay 0-60 years'], ['copay', 'Co-pay 0 to 60 years'],
    ['copay', 'Co-pay 0.05'], ['copay', 'Co-pay not applicable, 0'], ['copay', 'Deductible: 0'], ['copay', 'Co-pay: 10%'], ['copay', null],
    ['deductible', 'Deductible: 0,000'], ['deductible', 'Deductible 0/2'], ['bonus', 'NCB - nil'],
  ];
  for (const [rows, read] of [[printed, true], [notPrinted, false]]) {
    for (const [item, quote] of rows) {
      const [, factKey, value] = ZERO_ITEMS.find(([name]) => name === item);
      assert.equal(unreadOf(run(withFact(factKey, value, { quote }))).includes(item), !read, `${item}: ${quote}`);
    }
  }
});

test('unread: a positive value needs no quote', () => {
  for (const [factKey, value, item] of [['room_rent_limit', { amountMinor: 500000 }, 'room'], ['deductible', { amountMinor: 100 }, 'deductible'], ['copay_percent', { bp: 1000 }, 'copay'], ['ncb_current', { bp: 500 }, 'bonus']]) {
    assert.equal(unreadOf(run(withFact(factKey, value))).includes(item), false, item);
  }
  assert.equal(unreadOf(run(withFact('room_rent_limit', { amountMinor: 0 }))).includes('room'), true);
});

test('unread: a sub-limit is read only for its own treatment or when unscoped', () => {
  const eye = { message: 'Asha needs cataract surgery, the bill is Rs 90,000' };
  const knee = { message: 'Asha needs a knee replacement, the bill is Rs 90,000' };
  const scoped = (scopeKey, message, extra = {}) => Object.assign(withFact('sub_limit', { amountMinor: 100 }, { scopeKey, ...extra }), message);
  assert.equal(unreadOf(run(scoped('cataract', eye))).includes('sub_limit'), false);
  assert.equal(unreadOf(run(scoped('cataract', knee))).includes('sub_limit'), true);
  assert.equal(unreadOf(run(scoped('', knee))).includes('sub_limit'), false);
  const two = scoped('cataract', knee);
  two.facts.push({ factKey: 'sub_limit', scopeKey: 'knee_replacement', value: { amountMinor: 100 }, sourceIds: ['k'], holdingId: 'h-retail', status: 'extracted_unverified' });
  assert.equal(unreadOf(run(two)).includes('sub_limit'), false, 'every sub-limit fact is scanned');
  assert.equal(unreadOf(run(scoped('', knee, { status: 'conflicting' }))).includes('sub_limit'), true);
  const open = scoped('', knee);
  open.conflicts = [{ factKey: 'sub_limit', holdingId: 'h-retail' }];
  assert.equal(unreadOf(run(open)).includes('sub_limit'), true);
});

test('unread: only covers the patient is on get items, and a conflicting reading is asked, not listed', () => {
  const input = baseInput();
  input.memberRows['h-group'] = [{ memberId: 'm-ravi', state: 'confirmed' }];
  const out = run(input);
  assert.deepEqual(unreadOf(out, 'h-group'), []);
  assert.ok(unreadOf(out).includes('room'));
  const conflicted = baseInput();
  conflicted.facts = [...conflicted.facts, ...['room_rent_limit', 'deductible'].map((factKey) => (
    { factKey, value: { amountMinor: 100 }, sourceIds: [factKey], holdingId: 'h-retail', status: 'conflicting' }))];
  conflicted.facts = conflicted.facts.map((f) => (f.holdingId === 'h-retail' && ['copay_percent', 'ncb_current'].includes(f.factKey) ? { ...f, status: 'conflicting' } : f));
  const asked = run(conflicted);
  assert.equal(asked.kind, 'needs_answers');
  assert.ok(keysOf(asked).includes('doc_conflict'));
});

test('unread: a top-up with a zero deductible that is not printed is asked for it', () => {
  const topUp = (quote) => Object.assign(withFact('deductible', { amountMinor: 0 }, { quote }), {});
  for (const [quote, asked] of [['Deductible: Nil', true], ['Deductible: Rs 0', false]]) {
    const input = topUp(quote);
    input.answers.covers['h-retail'].kind = 'top_up';
    const out = run(input);
    assert.equal(out.kind === 'needs_answers' && keysOf(out).includes('doc_deductible'), asked, quote);
    if (!asked) assert.equal(unreadOf(out).includes('deductible'), false);
  }
});

test('unread: a maternity claim asks for an unread maternity wait on every cover', () => {
  const input = baseInput();
  input.message = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
  const out = run(input);
  assert.deepEqual(out.missing.filter((item) => item.key === 'doc_maternity_wait').map((item) => item.coverId), [...HOLDINGS]);
  for (const holdingId of HOLDINGS) input.facts.push({ factKey: 'waiting_maternity', value: { days: 0 }, sourceIds: ['m'], holdingId, status: 'extracted_unverified' });
  assert.equal(run(input).kind, 'scenario');
});

test('unread: a zero is not read when another figure follows it on the same line', () => {
  const rows = [
    ['copay', 'Co-pay: 0% to 20%', false], ['copay', 'Co-pay: 0% - 20%', false], ['copay', 'Co-pay: 0% or 10%', false],
    ['copay', 'Co-pay 0% up to age 60, 20% above', false], ['copay', 'Co-pay: 0% (२०% above 60)', false],
    ['copay', 'Co-pay: 0%', true], ['copay', 'Co-payment 0.00%', true], ['copay', 'Co-pay: 0%\nRoom rent 5000', false],
    ['deductible', 'Deductible: Rs 0/-', true], ['deductible', 'Deductible: 0 / 25000', false],
  ];
  for (const [item, quote, read] of rows) {
    const [, factKey, value] = ZERO_ITEMS.find(([name]) => name === item);
    assert.equal(unreadOf(run(withFact(factKey, value, { quote }))).includes(item), !read, `${item}: ${quote}`);
  }
});

test('one cover: an unread wait is asked on its own, and every other case keeps the direct answer', () => {
  const sole = (message, { waitFact = null, dropPed = false } = {}) => {
    const input = oneCover();
    input.answers = {};
    input.message = message;
    if (dropPed) input.facts = input.facts.filter((f) => f.factKey !== 'waiting_ped');
    if (waitFact) input.facts.push({ factKey: waitFact, value: { days: 0 }, sourceIds: ['w'], holdingId: 'h-retail', status: 'extracted_unverified' });
    if (waitFact) input.places.set('w', { documentId: 'doc-r', page: 6, quote: 'Maternity waiting period: 0 months' });
    return run(input);
  };
  const delivery = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
  const bypass = 'Asha needs a heart bypass, the bill is Rs 90,000';
  assert.deepEqual(sole(delivery).missing, [{ key: 'doc_maternity_wait', coverId: 'h-retail' }]);
  assert.equal(sole(delivery, { waitFact: 'waiting_maternity' }).kind, 'single_cover');
  assert.deepEqual(sole(bypass, { dropPed: true }).missing, [{ key: 'doc_ped_wait', coverId: 'h-retail' }]);
  assert.equal(sole(bypass).kind, 'single_cover');
  assert.equal(sole('Asha needs a hernia operation, the bill is Rs 90,000', { dropPed: true }).kind, 'single_cover');
});

// ---- a printed zero counts only when nothing qualifies it (#839) ----
test('unread: a zero with any qualifier, second figure or second line is not read', () => {
  const unreadRows = [
    ['copay', 'Co-payment: 0% if treated in network, else as per plan'], ['copay', 'Co-pay: 0% (waived on rider)'],
    ['copay', 'Co-pay: 0% in network, twenty percent outside'], ['copay', 'Co-pay in network: 0%'], ['copay', 'Co-pay: २०% or 0%'],
    ['copay', '20% co-pay above age 60, otherwise co-pay 0%'], ['copay', 'Co-pay (network): 0%\nCo-pay (outside network): 20%'],
    ['copay', 'Outside network twenty percent, in network co-pay 0%'], ['deductible', 'Deductible: Rs 0 or as per plan'],
    ['bonus', 'Current no-claim bonus: 0% if claimed'], ['copay', 'Co-pay: 0%\u2028as per plan'],
  ];
  const readRows = [
    ['copay', 'Co-pay: 0%'], ['copay', 'Co-payment 0.00%'], ['copay', 'Co-payment percentage: 0%'], ['deductible', 'Deductible: Rs 0/-'],
    ['deductible', 'Voluntary deductible: Rs. 0 only'], ['bonus', 'Current no-claim bonus: 0%'], ['copay', '  Co-pay (%) = 0 per cent.\n'],
  ];
  for (const [rows, read] of [[unreadRows, false], [readRows, true]]) {
    for (const [item, quote] of rows) {
      const [, factKey, value] = ZERO_ITEMS.find(([name]) => name === item);
      assert.equal(unreadOf(run(withFact(factKey, value, { quote }))).includes(item), !read, `${item}: ${JSON.stringify(quote)}`);
    }
  }
});

test('unread: a top-up with a qualified zero deductible is asked for it', () => {
  const input = withFact('deductible', { amountMinor: 0 }, { quote: 'Deductible: 0 or as per plan' });
  input.answers.covers['h-retail'].kind = 'top_up';
  assert.ok(keysOf(run(input)).includes('doc_deductible'));
});

const UNNAMED_DELIVERY = 'A caesarean delivery is planned, the bill is Rs 90,000';
const maternityFact = (holdingId, days = 0) => ({ factKey: 'waiting_maternity', value: { days }, sourceIds: [`${holdingId}-mat`], holdingId, status: 'extracted_unverified' });

test('maternity: a cover the patient is not on is never asked for its wait', () => {
  const input = baseInput();
  input.message = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
  input.memberRows['h-group'] = [{ memberId: 'm-ravi', state: 'confirmed' }];
  input.facts.push(maternityFact('h-retail'));
  const out = run(input);
  assert.equal(out.kind, 'scenario', JSON.stringify(out.missing));
  assert.deepEqual((out.missing ?? []).filter((item) => item.key === 'doc_maternity_wait'), []);
});

test('maternity: with the patient unresolved and one policy, an unread wait is asked', () => {
  const input = oneCover();
  input.answers = {};
  input.resolved = null;
  input.message = UNNAMED_DELIVERY;
  assert.deepEqual(run(input).missing, [{ key: 'doc_maternity_wait', coverId: 'h-retail' }]);
});

test('waits: a zero-day wait printed as nil or not applicable is unread', () => {
  const sole = (factKey, quote, message) => {
    const input = oneCover();
    input.answers = {};
    input.message = message;
    input.facts = input.facts.filter((f) => f.factKey !== factKey);
    input.facts.push({ factKey, value: { days: 0 }, sourceIds: ['w'], holdingId: 'h-retail', status: 'extracted_unverified' });
    if (quote !== null) input.places.set('w', { documentId: 'doc-r', page: 6, quote });
    return run(input);
  };
  const delivery = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
  const hypertensionClaim = 'Asha needs a heart bypass, the bill is Rs 90,000';
  for (const [quote, asked] of [
    ['Maternity waiting period: Nil', true], ['Maternity waiting period: N/A', true], ['Maternity: none', true], ['Maternity waiting period: Not Applicable', true],
    ['Maternity waiting period: nahi', true], ['Maternity waiting period: 0 days', false],
  ]) {
    assert.equal(sole('waiting_maternity', quote, delivery).kind, asked ? 'needs_answers' : 'single_cover', String(quote));
  }
  assert.deepEqual(sole('waiting_ped', 'Pre-existing disease waiting period: NA', hypertensionClaim).missing, [{ key: 'doc_ped_wait', coverId: 'h-retail' }]);
  assert.equal(sole('waiting_ped', 'Pre-existing disease waiting period: 0 months', hypertensionClaim).kind, 'single_cover');
  // A stored zero whose row is not just the label and a zero proves no wait and no length, so the wait stays open.
  for (const quote of ['Maternity is covered from the first day.', 'Maternity cover, national network.', null]) assert.equal(sole('waiting_maternity', quote, delivery).missing[0].key, 'open_wait', String(quote));
  assert.equal(sole('waiting_ped', 'Pre-existing diseases are covered from the first day.', hypertensionClaim).missing[0].key, 'open_wait');
});

// sub_limit has one value shape, money: { amountMinor }.
test('unread: a sub-limit without a positive amount is not a read limit', () => {
  const knee = 'Asha needs a knee replacement, the bill is Rs 90,000';
  for (const [value, read] of [[{ amountMinor: 0 }, false], [{ amountMinor: -100 }, false], [{ amountMinor: Number.NaN }, false], [{}, false], [{ amountMinor: '100' }, false], [{ amountMinor: 100 }, true]]) {
    const input = Object.assign(withFact('sub_limit', value), { message: knee });
    assert.equal(unreadOf(run(input)).includes('sub_limit'), !read, JSON.stringify(value));
  }
  const mixed = Object.assign(withFact('sub_limit', { amountMinor: 0 }), { message: knee });
  mixed.facts.push({ factKey: 'sub_limit', value: { amountMinor: 100 }, sourceIds: ['k'], holdingId: 'h-retail', status: 'extracted_unverified' });
  assert.equal(unreadOf(run(mixed)).includes('sub_limit'), false);
});

// Every maternity wording the route matcher lets through must also raise the maternity wait, or the claim is routed with the wait unasked.
test('maternity: each maternity word the route matcher accepts is classified as maternity', () => {
  const words = ['delivery', 'maternity', 'pregnancy', 'pregnant', 'caesarean', 'cesarean', 'caesarian', 'c-section', 'csection', 'c section', 'childbirth', 'birth', 'labour', 'lscs'];
  const accepted = words.filter((word) => isClaimRouteQuestion(`Which policy should I use for my wife's ${word}?`));
  assert.ok(accepted.includes('delivery'), 'the matcher probe still accepts a known word');
  for (const word of accepted) assert.ok(TREATMENT_CATEGORY.maternity.includes(word), word);
});

test('maternity: the wait is skipped only where neither the patient nor an unmatched person is on the cover', () => {
  const unmatched = { memberId: null, state: 'read' };
  const offPolicy = { memberId: 'm-asha', state: 'not_on_policy' };
  for (const [name, rows, asked] of [
    ['unmatched person', [unmatched], true],
    ['patient off the policy, unmatched person', [offPolicy, unmatched], true],
    ['patient read, not confirmed', [{ memberId: 'm-asha', state: 'read' }], true],
    ['patient off the policy', [offPolicy], false],
    ['unmatched row off the policy', [{ memberId: null, state: 'not_on_policy' }], false],
    ['nobody read on the cover', [], true],
    ['two rows, none for the patient', [{ memberId: 'm-ravi', state: 'confirmed' }, offPolicy], false],
    ['another member only', [{ memberId: 'm-ravi', state: 'confirmed' }], false],
  ]) {
    const input = baseInput();
    input.message = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
    input.facts.push(maternityFact('h-group'));
    input.memberRows['h-retail'] = rows;
    const covers = (run(input).missing ?? []).filter((item) => item.key === 'doc_maternity_wait').map((item) => item.coverId);
    assert.deepEqual(covers, asked ? ['h-retail'] : [], name);
  }
});

test('unread: the zero check keeps lines apart, folds full-width digits and accepts the plain forms', () => {
  const rows = [
    ['copay', 'Co-pay:\n0%', false], ['copay', 'Co-pay: \uff10%', true], ['copay', 'Copay \u2014 0%', true], ['deductible', 'Deductible (Rs.): 0', true],
    ['bonus', 'Earned no claim bonus: 0%', true], ['copay', 'Co-payment | 0%', false], ['copay', '1.6 Co-payment 0%', false], ['copay', 'Copay \u2014 0% or 10%', false],
  ];
  for (const [item, quote, read] of rows) {
    const [, factKey, value] = ZERO_ITEMS.find(([name]) => name === item);
    assert.equal(unreadOf(run(withFact(factKey, value, { quote }))).includes(item), !read, `${item}: ${JSON.stringify(quote)}`);
  }
});

test('waits: a non-zero wait stays read when its quote holds a refusal word', () => {
  const input = oneCover();
  input.answers = {};
  input.message = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
  input.facts.push({ factKey: 'waiting_maternity', value: { days: 730 }, sourceIds: ['w'], holdingId: 'h-retail', status: 'extracted_unverified' });
  input.places.set('w', { documentId: 'doc-r', page: 6, quote: 'Maternity waiting period: 24 months, waiver: none' });
  assert.equal(run(input).kind, 'single_cover');
});
