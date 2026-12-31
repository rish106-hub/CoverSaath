// KNO-353 review round 5: a source is never put under another policy's name, a name stands before the answer it belongs to, and a missing value does not take
// the rest of the answer with it. Synthetic policies, offline ports, local stubs only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ENDED, ENV, LEFT, POLICIES, amb, ask, askPorts, ended, fact, family, holdingId, home, limitOf, lineIn, run, said, sumOf } from './helpers/kno353.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { sealPrefix } from '../src/features/insurance-rules/policy-seal.js';
import { holdingsNamedApart, withoutPolicyNames } from '../src/features/insurance-rules/named-holding.js';

const DAY = '5 March 2025'; const K0 = ended('2025-03-05');
const P = POLICIES.P.name; const F = POLICIES.F.name; const M = POLICIES.M.name; const N = POLICIES.N.name;
const wait = days => fact('waiting_ped', { days });
const PED_ENV = { ...ENV, CHAT_PED_CONTEXT_ENABLED: 'true' };
const both = held => [held, Object.fromEntries(Object.entries(held).reverse())];
const has = (r, part) => assert.ok(r.text.includes(part), `"${part}" is missing: ${r.text}`);
const lacks = (r, part) => assert.ok(!r.shown.includes(part), `"${part}" is shown: ${r.text}`);
const unsure = () => ({ status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] });
const FILE = 'A document you uploaded with these policies has a line about this. I did not use it';

const BABY = 'Prithvi Suraksha maternity waiting period for delivery and new born baby?';
const BABY_LINE = 'Maternity waiting period is 24 months for delivery and new born baby cover, up to Rs 66,500.';
const CASE = ['doc_booklet', 'doc_hold-p', 'doc_hold-f'];
for (const [which, states] of [['the named policy', { P: [K0], F: [run] }], ['the other policy', { P: [run], F: [K0] }]]) {
  test(`one case, ${which} ended: the other policy's clause is never quoted under the named one`, async () => { for (const held of both(states)) {
    const r = await askPorts({ held, question: BABY, siblings: CASE, clauseTexts: { 'doc_hold-f': BABY_LINE }, reply: unsure });
    lacks(r, '66,500'); lacks(r, 'doc_hold-f'); assert.deepEqual(r.answer.sources, []);
  } });
  test(`one case, ${which} ended: a booklet of no policy is searched and not quoted`, async () => { for (const held of both(states)) {
    const r = await askPorts({ held, question: BABY, siblings: CASE, clauseTexts: { doc_booklet: BABY_LINE }, reply: unsure });
    lacks(r, '66,500'); assert.deepEqual(r.answer.sources, []); has(r, FILE);
  } });
}
test('one case: the named policy\'s own clause is still quoted', async () => { for (const held of both({ P: [K0], F: [run] })) {
  const r = await askPorts({ held, question: BABY, siblings: CASE, clauseTexts: { 'doc_hold-p': BABY_LINE.replace('66,500', '33,700'), 'doc_hold-f': BABY_LINE }, reply: unsure });
  has(r, '33,700'); lacks(r, '66,500'); assert.deepEqual(r.answer.sources.map(source => source.holding_id), ['hold-p']);
} });
test('one case: a passage from the other policy\'s document is not used either', async () => { for (const held of both({ P: [K0], F: [run] })) {
  const passage = (id, text) => ({ id: `chunk-${id}`, text, sourceDocumentId: `doc_hold-${id}`, sourceRef: `ref-${id}`, scope: 'own_pdf' });
  const passages = [passage('f', BABY_LINE), passage('p', BABY_LINE.replace('66,500', '33,700'))];
  const r = await askPorts({ held, question: BABY, siblings: CASE, passages, reply: (i, task) => (task === 'chat_answer' ? said('It is up to the printed amount.', i.payload.facts.filter(slot => /66,500|33,700/.test(slot.value)).map(slot => slot.fact_id)) : {}) });
  assert.ok(!r.sent.includes('66,500'), 'sent to a model'); assert.equal(r.answer.answer_source, 'model', r.text); assert.deepEqual(r.answer.sources.map(source => source.document_id), ['doc_hold-p']);
} });

// The model cites the one line that prints `amount`.
const citing = amount => () => ({ async generate({ prompt }) {
  const slot = parseRenderedReference(prompt).payload.facts?.find(item => String(item.value).includes(amount));
  return { output: slot ? said(`It says: "${slot.value}"`, [slot.fact_id]) : unsure(), totalUsage: { inputTokens: 1, outputTokens: 1 } };
} });
const sick = (held, options) => home(held, { env: PED_ENV, household: family(Object.keys(held)), ...options });
const diabetes = id => `Diabetes hospitalisation is covered up to Rs ${POLICIES[id].maternity}.`;
test('one ended policy left out, two running, the model cites one of them: the answer does not open with a policy that does not print the amount', async () => {
  let served = 0;
  for (const held of both({ K: [K0], M: [run], N: [run] })) for (const [cited, other] of [['M', 'N'], ['N', 'M']]) {
    const amount = POLICIES[cited].maternity;
    const r = await ask(sick(held, { mode: 'cite', wording: diabetes, agent: citing(amount) }), 'My mother has diabetes, will the claim be paid?');
    if (r.answer.answer_source === 'model' && r.text.split('\n')[0].includes(amount)) served += 1;
    for (const shown of [r.text, r.answer.card.headline]) assert.ok(!shown.split(/Depends|It says/)[0].includes(POLICIES[other].name), shown);
    has(r, LEFT(POLICIES.K.name, DAY, Object.keys(held).filter(id => id !== 'K').map(id => POLICIES[id].name).join(' and ')));
  }
  assert.equal(served, 4, 'control: the model answer is served');
});

test('the name of the one policy shown stands before "Depends", once', async () => {
  for (const held of both({ P: [K0, wait(1111), limitOf('P')], F: [run, wait(999)] })) for (const [question, term] of [['Is diabetes covered under Prithvi Suraksha?', '1111'], ['Is ambulance covered under Prithvi Suraksha?', '1,700']]) for (const mode of ['off', 'cite']) {
    const r = await ask(sick(held, { mode }), question);
    assert.ok(r.text.startsWith(`${P}: Depends`), r.text); has(r, term); has(r, ENDED(P, DAY));
    for (const shown of [r.text, r.answer.card.answer, r.answer.card.headline]) { assert.ok(shown.startsWith(`${P}: `), shown); assert.ok(!shown.includes(`${P}: ${P}`), shown); }
  }
});
test('the late name: which answers get it in front', () => {
  const tags = new Map([['a', 'Life'], ['b', 'Gold Plus']]);
  const of = (text, shown, strict = true) => sealPrefix({ text, shown, tags, strict }).prefix;
  assert.equal(of('Depends. Life: 5 days', ['a']), 'Life: ');
  assert.equal(of('Depends. Life: 5 days', ['a'], false), '', 'no ended policy in scope');
  for (const text of ['Life: 5 days', '- Life: 5 days', 'Gold Plus: not read\nLife: 5 days', 'From your documents:\nLife: 5 days']) assert.equal(of(text, ['a']), '', text);
  assert.equal(of('Depends. Life: 5\nGold Plus: 6', ['a', 'b']), '');
});

const premium = rupees => fact('premium_total', { amountMinor: rupees * 100 });
for (const [question, states, name] of [['What is the sum insured of Tarang Family and is ambulance covered?', { P: [run, sumOf('P')], F: [run] }, 'the sum insured'],
  ['What is the premium of Tarang Family and is ambulance covered?', { P: [run, premium(9119)], F: [run] }, 'the premium'],
  ['What is my sum insured and is ambulance covered?', { P: [K0, sumOf('P')], F: [run] }, 'the sum insured'],
  ['What is my sum insured and is robotic surgery for ambulance cases covered?', { P: [K0, sumOf('P')], F: [run] }, 'the sum insured']]) {
  test(`"${question}": the second part is answered and the missing value is said`, async () => { for (const held of both(states)) {
    const r = await ask(home(held, { mode: 'cite', wording: amb }), question);
    assert.equal(r.answer.answer_source, 'model', r.text); has(r, '2,900'); lacks(r, '1,700'); lacks(r, '5,00,000'); lacks(r, '9,119');
    assert.equal(r.text.split(`${F}: I have not read ${name} for this policy yet.`).length, 2, r.text);
    assert.equal(r.answer.card.answer, r.text); assert.equal(r.exchanges[0].assistant.text, r.text);
    // A model that is down or finds nothing, keeps the line too.
    for (const mode of ['off', 'failure', 'unknown']) assert.equal((await ask(home(held, { mode, wording: amb }), question)).text.split(`${F}: I have not read ${name} for this policy yet.`).length, 2, mode);
    const verdict = await ask(home({ ...held, F: [run, limitOf('F')] }, { mode: 'cite', wording: amb }), question);
    has(verdict, '2,900'); has(verdict, `${F}: I have not read ${name} for this policy yet.`);
  } });
}
test('a verdict from a held value keeps its place, and the missing value is said after it', async () => {
  for (const mode of ['off', 'cite']) {
    const r = await ask(home({ P: [K0, sumOf('P')], F: [run, fact('waiting_specific', { days: 720 })] }, { mode, wording: amb }), 'Is knee surgery covered from day one, and my sum insured?');
    assert.match(r.text, /^Tarang Family: Depends - /, r.text); has(r, '720-day'); has(r, `${F}: I have not read the sum insured for this policy yet.`);
  }
});
test('a second part that is no topic of its own is answered too', async () => {
  const wording = () => 'Robotic surgery is covered up to Rs 45,600 in a year.';
  const r = await ask(home({ P: [K0, sumOf('P')], F: [run] }, { mode: 'cite', wording }), 'What is my sum insured and is robotic surgery covered?');
  assert.equal(r.answer.answer_source, 'model', r.text); has(r, '45,600'); has(r, `${F}: I have not read the sum insured for this policy yet.`);
});
test('a question for the missing value of a named plan is no second question: no answer model, and no amount from its wording', async () => {
  const wording = () => 'Sum insured options under this plan are Rs 5,00,000 and Rs 10,00,000.';
  for (const P0 of [run, K0]) for (const question of ['What is the sum insured of Tarang Family?', 'Tarang Family ka sum insured kitna hai?']) {
    const r = await askPorts({ held: { P: [P0, sumOf('P')], F: [run] }, question, wording, reply: (i, task) => (task === 'chat_answer' ? said('It is Rs 5,00,000.', [lineIn(i, '5,00,000')]) : {}) });
    assert.ok(!r.inputs.some(item => item.task === 'chat_answer'), question); assert.ok(r.text.startsWith(`${F}: I have not read the sum insured for this policy yet.`), r.text);
  }
});
test('an earlier answer about another running policy does not fill the missing value', async () => {
  const history = [{ id: 'u0', role: 'user', text: `What is the sum insured of ${P}?` }, { id: 't0', role: 'assistant', text: 'Sum insured: INR 5,00,000 (from your policy schedule).' }];
  const r = await askPorts({ held: { P: [run, sumOf('P')], F: [run] }, history, traces: { t0: ['hold-p'] }, wording: amb, question: 'What is the sum insured of Tarang Family and is ambulance covered?', reply: (i, task) => (task === 'chat_answer' ? said('The sum insured is Rs 5,00,000. Ambulance is up to Rs 2,900.', [lineIn(i, '2,900')]) : {}) });
  assert.equal(r.answer.model_status, 'numbers_unverified'); lacks(r, '5,00,000'); has(r, '2,900'); has(r, `${F}: I have not read the sum insured for this policy yet.`);
});
test('the model found nothing: an own clause is not shown without a source', async () => {
  const r = await askPorts({ held: { P: [K0, sumOf('P')], F: [run] }, question: 'What is my sum insured and is ambulance covered?', siblings: ['doc_hold-f'], clauseTexts: { 'doc_hold-f': amb('F') }, wording: amb, reply: unsure });
  has(r, `${F}: I have not read the sum insured for this policy yet.`); has(r, 'I did not find a line that answers the rest of your question.'); lacks(r, '2,900');
});
test('a plain question for a missing value runs no answer model', async () => {
  for (const question of ['What is my sum insured?', 'mera premium kitna hai', 'What is my current health insurance sum insured?']) {
    const r = await askPorts({ held: { P: [K0, sumOf('P'), premium(9119)], F: [run] }, question, wording: () => 'The current sum insured and premium of this health insurance are printed in the schedule.', reply: unsure });
    assert.ok(!r.inputs.some(item => item.task === 'chat_answer'), question); has(r, `${F}: I have not read`);
  }
});

const room = id => `Room rent is limited to Rs ${id === 'C' ? '4,321' : '5,432'} per day.`;
for (const question of ['What is the room rent limit in Care and Shield?', 'Shield aur Care ka room rent limit?', 'room rent limit under Care or Shield?']) test(`"${question}" searches without both names`, async () => {
  for (const held of both({ C: [K0], U: [run] })) { const r = await ask(home(held, { wording: room }), question); has(r, 'Care: "Room rent is limited to Rs 4,321'); has(r, 'Shield: "Room rent is limited to Rs 5,432'); has(r, ENDED('Care', DAY)); }
});
test('only names joined to a plan that is meant leave the search text', () => {
  const names = new Map([['c', { productName: 'Care', insurerName: 'Tarnis Health' }], ['l', { productName: 'Life', insurerName: 'Pellivar General' }], ['g', { productName: 'Gold', insurerName: 'Pellivar General' }]]);
  const text = value => withoutPolicyNames({ text: value, holdingIds: ['c', 'l', 'g'], names });
  assert.equal(text('Life ya Care ka room rent limit'), 'room rent limit');
  assert.equal(text('my Gold policy life and care support'), 'policy life and care support');
});

test('"Do I get cover for life?" does not name the ended plan Life', async () => { for (const held of both({ Z: [K0], M: [run] })) {
  has(await ask(home(held), 'Do I get cover for life?'), LEFT('Life', DAY, M));
  const names = new Map([['z', { productName: 'Life', insurerName: 'Tarnis Health' }], ['m', { productName: M, insurerName: 'Vantrel Assurance' }]]);
  const named = text => holdingsNamedApart({ text, candidates: ['z'], others: ['m'], names });
  assert.deepEqual([named('Am I covered for life?'), named('cover under Life')], [[], ['z']]);
} });

// The mother is on one running policy and the person on the other, both with declared diabetes: two disease lines, from two policies.
const row = (id, relation) => ({ id: `row-${id}-${relation}`, holdingId: holdingId(id), memberId: `m-${relation}`, state: 'confirmed', page: 1, insuredSince: null, listedConditions: null });
const twoSick = (held) => {
  const base = family(Object.keys(held));
  return home(held, { env: PED_ENV, household: { ...base, declarations: [...base.declarations, { ...base.declarations[0], id: 'decl-self', memberId: 'm-self' }], rowsByHolding: { 'hold-m': [row('M', 'mother')], 'hold-n': [row('N', 'self')], 'hold-k': [row('K', 'self')] } } });
};
test('each disease line names its policy when an ended one is left out, and none does when all are running', async () => {
  const held = { M: [run, wait(999)], N: [run, wait(777)] };
  for (const order of both({ K: [K0, wait(1111)], ...held })) {
    const r = await ask(twoSick(order), 'Is diabetes covered?');
    for (const [name, person, days] of [[M, 'Mother (Sunita Verma)', '999'], [N, 'You (Ravi Verma)', '777']]) {
      assert.ok(r.text.split('\n').some(line => line.startsWith(`${name}: ${person}: Diabetes`) && line.includes(`${days} days`)), r.text);
      assert.equal(r.text.split(`${person}: Diabetes`).length, r.text.split(`${name}: ${person}: Diabetes`).length, r.text);
    }
    lacks(r, '1111');
  }
  lacks(await ask(twoSick(held), 'Is diabetes covered?'), `${M}: `);
});
