import test from 'node:test';
import assert from 'node:assert/strict';
import { scopedFactAsk, scopedFactAnswer } from '../src/backend/services/scoped-fact-answer.js';
import { resolveMembers } from '../src/features/household-reasoning/member-resolve.js';

// Scoped, cited member answers (EB-A5, rows a to m). No database; synthetic values only.

const MEMBERS = Object.freeze([
  { id: 'mem-self', relation: 'self', name: 'Selfsyn', names: ['Selfsyn'] },
  { id: 'mem-wife', relation: 'spouse', name: 'Wifesyn', names: ['Wifesyn'] },
  { id: 'mem-mum', relation: 'mother', name: 'Mumsyn', names: ['Mumsyn'] },
]);
const WIFE_SINCE = '2021-04-01';
const MUM_SINCE = '2019-07-07';

let counter = 0;
const fact = (factKey, value, { holdingId, scopeKey = '', tier = 'own_pdf', status = 'extracted_unverified', alternatives = [], page = 2, memberId = null, captureMethod = null, id } = {}) => {
  counter += 1;
  return {
    id: id ?? `hmf-${String(counter).padStart(3, '0')}`, factKey, scopeKey, tier, status, value, alternatives, captureMethod, resolvesFactIds: [], holdingId, memberId,
    ...(page === null || tier !== 'own_pdf' ? {} : { place: { documentId: `doc-${holdingId}`, page, quote: 'SYN printed line' } }),
  };
};
const member = (holdingId, memberId, insuredSince, { state = 'confirmed', page = 3, rowHoldingId = holdingId, suffix = '' } = {}) =>
  ({ id: `hm-${holdingId}-${memberId}${suffix}`, holdingId: rowHoldingId, memberId, state, source: 'document', relationPrinted: 'other', insuredSince, page });

const factsOf = (holdingId, { sum, start, end, wait }) => [
  fact('sum_insured', { amountMinor: sum }, { holdingId }),
  fact('start_date', { iso: start }, { holdingId }),
  fact('end_date', { iso: end }, { holdingId }),
  fact('waiting_specific', { days: wait }, { holdingId, scopeKey: 'hernia' }),
];
const VALUES_A = { sum: 50000000, start: '2025-04-01', end: '2026-03-31', wait: 730 };
const VALUES_B = { sum: 100000000, start: '2024-06-15', end: '2027-06-14', wait: 1095 };
const holding = (id, members, facts) => ({ holding: { id }, memoryFacts: facts, members, productTerms: null });
const two = ({ onA = [], onB = [], factsA = factsOf('hold-a', VALUES_A), factsB = factsOf('hold-b', VALUES_B) } = {}) => [
  holding('hold-a', onA.map(([id, since, options]) => member('hold-a', id, since, options)), factsA),
  holding('hold-b', onB.map(([id, since, options]) => member('hold-b', id, since, options)), factsB),
];
const WIFE_ON_A = () => two({ onA: [['mem-wife', WIFE_SINCE]], onB: [['mem-mum', MUM_SINCE]] });

const answer = (raw, inputs, extra = {}) => {
  const resolved = resolveMembers(raw, MEMBERS);
  return scopedFactAnswer({ question: resolved.tokenised, resolved, members: MEMBERS, inputs, ...extra });
};
const text = result => result.lines.map(line => line.text).join('\n');

const asks = who => [
  `what is ${who}'s sum insured`, `since when is ${who} insured`, `when does ${who}'s policy start`, `when does ${who}'s policy end`,
  `what is ${who}'s hernia waiting period`,
];
const A_VALUES = ['5,00,000', '1 Apr 2021', '1 Apr 2025', '31 Mar 2026', '730 days'];
const B_VALUES = ['10,00,000', '7 Jul 2019', '15 Jun 2024', '14 Jun 2027', '1095 days'];

test('a: wife on policy A only shows only the A values', () => {
  asks('my wife').forEach((question, index) => {
    const result = answer(question, WIFE_ON_A());
    assert.equal(result.lines.length, 1, question);
    assert.ok(text(result).includes(A_VALUES[index]), `${question}: ${text(result)}`);
    assert.ok(text(result).startsWith('Spouse (Wifesyn), Policy A: '), text(result));
    const json = JSON.stringify(result);
    for (const hidden of [...B_VALUES, MUM_SINCE, 'Policy B', 'hold-b', 'Mumsyn', '100000000']) assert.ok(!json.includes(hidden), `${question}: ${hidden}`);
  });
});

test('b: mum on policy B only shows only the B values', () => {
  asks('my mum').forEach((question, index) => {
    const result = answer(question, WIFE_ON_A());
    assert.equal(result.lines.length, 1, question);
    assert.ok(text(result).includes(B_VALUES[index]), `${question}: ${text(result)}`);
    assert.ok(text(result).startsWith('Mother (Mumsyn), Policy B: '), text(result));
    const json = JSON.stringify(result);
    for (const hidden of [...A_VALUES, WIFE_SINCE, 'Policy A', 'hold-a', 'Wifesyn', '50000000']) assert.ok(!json.includes(hidden), `${question}: ${hidden}`);
  });
});

test('c: wife on both policies gets one line per policy with that policy value', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE]], onB: [['mem-wife', '2022-05-05']] });
  const result = answer("what is my wife's sum insured", inputs, { planTags: new Map([['hold-a', 'Plan Alpha']]) });
  assert.deepEqual(result.lines.map(line => line.text), [
    "Spouse (Wifesyn), Plan Alpha: the policy's sum insured is INR 5,00,000 (from your policy schedule, page 2).",
    "Spouse (Wifesyn), Policy B: the policy's sum insured is INR 10,00,000 (from your policy schedule, page 2).",
  ]);
  assert.deepEqual(result.trace.holdingIds, ['hold-a', 'hold-b']);
  assert.deepEqual(result.trace.chunkIds, ['member:mem-wife', 'member-table']);
  assert.deepEqual(result.items.map(item => item.holdingId), ['hold-a', 'hold-b']);
  assert.equal(result.lines[0].id, `fact:${result.items[0].sourceIds[0]}`);
  assert.equal(result.kind, 'scoped_fact');
  assert.equal(result.intent, 'schedule_fact');
});

test('d: a missing insured-since date is not read and no year appears', () => {
  const result = answer('since when is my wife insured', two({ onA: [['mem-wife', null]] }));
  assert.equal(text(result), 'Spouse (Wifesyn), Policy A: the insured-since date has not been read from your policy schedule.');
  assert.doesNotMatch(JSON.stringify(result), /20\d\d/);
  assert.equal(result.items[0].value, null);
  assert.equal(result.items[0].citation, null);
});

test('e: two member rows with different insured-since dates are not read', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE], ['mem-wife', '2022-01-01', { suffix: '-2' }]] });
  assert.match(text(answer('since when is my wife insured', inputs)), /has not been read/);
  assert.match(text(answer('since when is my wife insured', two({ onA: [['mem-wife', '2026-02-31']] }))), /has not been read/);
});

test('f: rows in another state give no answer', () => {
  for (const state of ['read', 'not_on_policy']) {
    assert.equal(answer("what is my wife's sum insured", two({ onA: [['mem-wife', WIFE_SINCE, { state }]] })), null, state);
  }
});

test('g: a person who cannot be pinned down gives no answer', () => {
  const inputs = WIFE_ON_A();
  assert.equal(answer("what is my wife's sum insured", two()), null, 'in no holding');
  assert.equal(answer("what is my dad's sum insured", inputs), null, 'relation not in the household');
  assert.equal(answer("what is my wife's sum insured under my mum's policy", inputs), null, 'two people');
  const daughters = [...MEMBERS, { id: 'mem-d1', relation: 'daughter', name: 'D1', names: ['D1'] }, { id: 'mem-d2', relation: 'daughter', name: 'D2', names: ['D2'] }];
  const resolved = resolveMembers("what is my daughter's sum insured", daughters);
  assert.equal(resolved.ambiguous, true);
  assert.equal(scopedFactAnswer({ question: resolved.tokenised, resolved, members: daughters, inputs }), null);
});

test('h: member-scoped facts and other holdings never show', () => {
  const inputs = two({
    onA: [['mem-wife', WIFE_SINCE], ['mem-mum', MUM_SINCE, { rowHoldingId: 'hold-b' }]],
    factsA: [
      fact('sum_insured', { amountMinor: 33300000 }, { holdingId: 'hold-a', memberId: 'mem-mum', id: 'hmf-000a' }),
      fact('sum_insured', { amountMinor: 44400000 }, { holdingId: 'hold-b', id: 'hmf-000b' }),
      fact('sum_insured', { amountMinor: 55500000 }, { holdingId: null, id: 'hmf-000c' }),
      fact('sum_insured', { amountMinor: 50000000 }, { holdingId: 'hold-a' }),
    ],
  });
  const result = answer("what is my wife's sum insured", inputs);
  assert.match(text(result), /INR 5,00,000 /);
  assert.doesNotMatch(JSON.stringify(result), /3,33,000|4,44,000|5,55,000|hmf-000/);
  assert.equal(answer("what is my mum's sum insured", two({ onA: [['mem-mum', MUM_SINCE, { rowHoldingId: 'hold-b' }]] })), null);
});

test('i: a scoped wait answers only its own condition and an unscoped wait never does', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE]], factsA: [
    fact('waiting_specific', { days: 730 }, { holdingId: 'hold-a', scopeKey: 'hernia' }),
    fact('waiting_specific', { days: 365 }, { holdingId: 'hold-a' }),
  ] });
  assert.match(text(answer("what is my wife's hernia waiting period", inputs)), /waiting period for hernia is 730 days/);
  const cataract = answer("what is my wife's cataract waiting period", inputs);
  assert.equal(text(cataract), 'Spouse (Wifesyn), Policy A: the waiting period for cataract has not been read from your policy schedule.');
  assert.doesNotMatch(JSON.stringify(cataract), /365|730/);
});

test('i: differing knee and hip readings are not read as one joint replacement wait', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE]], factsA: [
    fact('waiting_specific', { days: 730 }, { holdingId: 'hold-a', scopeKey: 'knee_replacement' }),
    fact('waiting_specific', { days: 1095 }, { holdingId: 'hold-a', scopeKey: 'hip_replacement' }),
  ] });
  const result = answer("what is my wife's joint replacement waiting period", inputs);
  assert.match(text(result), /has not been read/);
  assert.doesNotMatch(JSON.stringify(result.lines), /730|1095/);
});

test('j: a conflicting sum insured shows no amount', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE]], factsA: [
    fact('sum_insured', null, { holdingId: 'hold-a', status: 'conflicting', alternatives: [{ amountMinor: 50000000 }, { amountMinor: 70000000 }] }),
  ] });
  const result = answer("what is my wife's sum insured", inputs);
  assert.equal(text(result), 'Spouse (Wifesyn), Policy A: two readings of the sum insured do not agree. Settle it in your policy setup.');
  assert.doesNotMatch(text(result), /INR|\d,\d/);
  assert.equal(result.items[0].state, 'conflicting');
});

test('j: a conflicting start date is never replaced by the policy period', () => {
  const inputs = two({ onA: [['mem-wife', WIFE_SINCE]], factsA: [
    fact('start_date', null, { holdingId: 'hold-a', status: 'conflicting', alternatives: [{ iso: '2025-04-01' }, { iso: '2025-05-01' }] }),
    fact('policy_period', { startIso: '2025-04-01', endIso: '2026-03-31' }, { holdingId: 'hold-a' }),
  ] });
  assert.match(text(answer("when does my wife's policy start", inputs)), /do not agree/);
  assert.match(text(answer("when does my wife's policy end", inputs)), /ends on 31 Mar 2026/);
});

test('k: near-miss questions give no answer', () => {
  for (const question of [
    'what is my sum insured', 'is my wife covered for hernia', 'since when is my wife not insured', "what is my wife's sum insured and room rent",
    'should my wife increase her sum insured', 'when is my wife covered', "what is my wife's policy number", "when does my wife's policy end and should i port",
  ]) {
    assert.equal(scopedFactAsk(resolveMembers(question, MEMBERS).tokenised), null, question);
    assert.equal(answer(question, WIFE_ON_A()), null, question);
  }
});

const SHAPES = {
  since: [
    'since when is my wife insured', 'since when has my wife been covered under this policy', 'when was my wife insured',
    'from when was my wife first covered in my policy', "what is my wife's insured since date", 'meri wife kab se insured hai', 'meri biwi kab se cover hai',
    "since when is my mother in law insured by my mother in law's policy",
  ],
  sum_insured: [
    "what is my wife's sum insured", "what's my wife's sum insured under my policy", "whats my wife's sum insured", "how much is my wife's sum insured",
    "show my wife's sum insured", "show me my wife's sum insured", "my wife's sum insured", 'what is the sum insured for my wife', 'how much is the sum insured of my wife', 'what is the sum insured for my wife under this policy',
    'how much is my wife insured for', 'meri wife ka sum insured kitna hai', 'mummy ka sum insured kya hai', "can you tell me what is my wife's sum insured, please?",
    'What is my wife’s sum insured?',
  ],
  start: [
    "when did my wife's policy start", "when does my wife's insurance policy start", "what is the start date of my wife's policy", "what is my wife's policy start date",
    'meri wife ki policy kab start hui', 'meri wife ki policy kab shuru hui thi',
  ],
  end: [
    "when does my wife's policy end", "when will my wife's policy expire", "when is my wife's insurance policy expiring", "when is my wife's policy ending",
    "what is the end date of my wife's policy", "what is the expiry date of my wife's policy", "what is my wife's policy expiry date",
    'meri wife ki policy kab khatam hogi', 'meri wife ki policy kab expire hoti hai', 'meri wife ki policy kab end ho rahi hai',
  ],
  wait: [
    'what is the waiting period for cataract for my wife', 'how long is the waiting period of hernia for my wife', "what is my wife's joint replacement waiting period",
    "how long is my wife's waiting period for hysterectomy", 'meri wife ke liye piles ka waiting period kitna hai', "what is my wife's tonsils waiting period",
  ],
};

test('l: every accepted shape reads as its ask', () => {
  for (const [ask, questions] of Object.entries(SHAPES)) {
    for (const question of questions) {
      const found = scopedFactAsk(resolveMembers(question, MEMBERS).tokenised);
      assert.equal(found?.ask, ask, question);
      assert.equal(found.self, false, question);
    }
  }
  const conditions = SHAPES.wait.map(question => scopedFactAsk(resolveMembers(question, MEMBERS).tokenised).condition);
  assert.deepEqual(conditions, ['cataract', 'hernia', 'joint_replacement', 'hysterectomy', 'piles', 'tonsil']);
});

test('l: a name token and a self question are accepted', () => {
  const byName = answer("what is Wifesyn's sum insured", WIFE_ON_A());
  assert.match(text(byName), /INR 5,00,000/);
  const own = two({ onA: [['mem-self', '2018-01-02']] });
  for (const question of ['since when am i insured', 'since when have i been covered in my policy', 'main kab se insured hoon', 'mein kab se cover hu']) {
    assert.deepEqual(scopedFactAsk(question), { ask: 'since', self: true, condition: null }, question);
    assert.match(text(answer(question, own)), /^You \(Selfsyn\), Policy A: insured since 2 Jan 2018 \(from your policy schedule, page 3\)\.$/, question);
  }
  assert.equal(answer('since when am i insured', own, {}).items[0].factKey, 'insured_since');
  assert.equal(scopedFactAnswer({ question: 'since when am i insured', resolved: { hits: [], ambiguous: false }, members: [MEMBERS[1]], inputs: own }), null);
});

test('m: inputs are not mutated, and each tier names its own source', () => {
  const inputs = WIFE_ON_A();
  const before = structuredClone(inputs);
  const result = answer("what is my wife's sum insured", inputs);
  assert.deepEqual(inputs, before);
  assert.equal(result.lines[0].page, 2);
  assert.equal(result.lines[0].source, 'own_pdf');
  assert.deepEqual(result.items[0].citation, { page: 2, quote: 'SYN printed line', documentId: 'doc-hold-a' });

  const tiered = (tier, status, extra) => answer("what is my wife's sum insured", [holding('hold-a', [member('hold-a', 'mem-wife', WIFE_SINCE)], [
    fact('sum_insured', { amountMinor: 50000000 }, { holdingId: 'hold-a', tier, status, ...extra }),
  ])]);
  const declared = tiered('user_declaration', 'user_confirmed', { captureMethod: 'typed' });
  assert.equal(text(declared), "Spouse (Wifesyn): the policy's sum insured is INR 5,00,000 (confirmed by you).");
  assert.equal(declared.lines[0].source, 'owner statement');
  assert.equal(declared.lines[0].page, null);
  // Insurer wording resolves only for a product term, such as a condition's waiting period.
  const insurer = answer("what is my wife's hernia waiting period", [holding('hold-a', [member('hold-a', 'mem-wife', WIFE_SINCE)], [
    fact('waiting_specific', { days: 730 }, { holdingId: 'hold-a', scopeKey: 'hernia', tier: 'ida_wording', status: 'reviewed_reference' }),
  ])]);
  assert.equal(text(insurer), "Spouse (Wifesyn): the waiting period for hernia is 730 days (from your insurer's wording).");
  assert.equal(insurer.lines[0].source, 'insurer_wording');
  assert.match(text(tiered('own_pdf', 'extracted_unverified', { page: null })), /\(from your policy schedule\)\.$/);
});
