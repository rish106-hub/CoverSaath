// KNO-353 round 4: F1 to F13, and the exit every answer path must pass.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ENDED, ENV, LEFT, POLICIES, amb, ask, askPorts, ended, fact, holdingId, holdingsOfWordingDocuments, home, lineIn, limitOf, mat, run, said, sumOf } from './helpers/kno353.mjs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { UNLINKED_TAG, choiceLabel, sealPrefix, shownHoldings } from '../src/features/insurance-rules/policy-seal.js';
import { holdingsNamedApart } from '../src/features/insurance-rules/named-holding.js';

const K0 = ended('2025-03-05'); const DAY = '5 March 2025';
const K = POLICIES.K.name; const M = POLICIES.M.name;
const m = (key, rupees) => fact(key, { amountMinor: rupees * 100 });
const has = (r, part) => assert.ok(r.text.includes(part), `"${part}" is missing: ${r.text}`);
const lacks = (r, part) => assert.ok(!r.shown.includes(part), `"${part}" is shown: ${r.text}`);
const lineOf = (r, part) => { const lines = r.text.split('\n').filter(line => line.includes(part)); assert.equal(lines.length, 1, `"${part}": ${r.text}`); return lines[0]; };
const FILE = 'A document you uploaded with these policies has a line about this. I did not use it, because it is not linked to any policy and I cannot tell which one it belongs to.';
const REST = 'I did not find a line that answers the rest of your question.';
const SIB = ['doc_booklet', 'doc_hold-k', 'doc_hold-m'];
const BOOKLET = { doc_booklet: 'Maternity expenses are covered up to Rs 9,900 as this booklet prints.' };
const unsure = () => ({ status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] });
const both = held => [held, Object.fromEntries(Object.entries(held).reverse())];

for (const [state, name] of [[K0, 'F1 ended'], [run, 'F10 running']]) for (const q of ["What is Life's sum insured?", 'What is the sum insured of Life?', 'What is the sum insured under Life?', 'Life ka sum insured kitna hai?', 'Life sum insured?']) {
  test(`${name}: ${q}`, async () => { for (const held of both({ Z: [state], G: [run, sumOf('G')] })) {
    const r = await ask(home(held), q);
    assert.equal(r.text, `Life: I have not read the sum insured for this policy yet.${state === K0 ? `\n\n${ENDED('Life', DAY)}` : ''}`);
  } });
}
test('F1 a missed name is never silent: the value line names the policy it is from', async () => {
  const r = await ask(home({ Z: [K0], G: [run, sumOf('G')] }), 'Tell me sum insured, Life one');
  assert.equal(r.text, `Gold: Sum insured: INR 6,00,000 (from your policy schedule).\n\n${LEFT('Life', DAY, 'Gold')}`);
});
test('F1 which texts name a one-word plan', () => {
  const says = (text, productName) => holdingsNamedApart({ text, candidates: ['e'], others: ['r'], names: new Map([['e', { productName, insurerName: 'Tarnis Health' }], ['r', { productName: 'Gold', insurerName: 'Pellivar General' }]]) }).length === 1;
  for (const [plan, text] of [['Care', 'Is it covered under Care?'], ['Care', 'premium of Care'], ['Care', 'meri care policy'], ['Life', 'Life ki limit'], ['Life', 'sum insured in Life']]) assert.ok(says(text, plan), text);
  for (const [plan, text] of [['Care', 'Is day care treatment covered?'], ['Care', 'home care'], ['Care', 'Is intensive care covered?'], ['Care', 'critical care plan'], ['Care', 'the care at home'], ['Care', 'my health care policy'], ['Care', 'covered under care of a doctor'],
    ['Life', 'end of life care'], ['Life', 'Is it covered at the end of life?'], ['Life', 'What is the limit for life saving drugs?']]) assert.ok(!says(text, plan), text);
});

const planned = (id, sum, wait, start, end) => [fact('sum_insured', { amountMinor: sum * 100 }, { status: 'user_confirmed', tier: 'user_declaration' }), fact('waiting_specific', { days: wait }, { status: 'reviewed_reference', tier: 'ida_wording' }), fact('policy_period', { startIso: start, endIso: end }, { status: 'user_confirmed', tier: 'user_declaration' })];
const PLAN = { K: planned('K', 511000, 1717, '2024-03-06', '2025-03-05'), M: planned('M', 1022000, 888, '2026-06-01', '2027-05-31') };
async function plan(held, question) {
  const { answer } = await createOfflineChat(home(held)).ask(question, { procedure: { planned_date: '2027-02-01', estimated_cost_inr: 700000 } });
  return { answer, text: answer.answer, shown: JSON.stringify(answer) };
}
test('F2 the planner works from each running policy alone and from no ended one', async () => { for (const held of both(PLAN)) {
  const r = await plan(held, 'I am planning knee surgery under my old policy, how much will I pay?');
  assert.equal(r.text.split('\n').find(line => line.startsWith(K)), `${K}: I have not compared your plan with this policy, because it has ended.`);
  assert.ok(lineOf(r, '10,22,000').startsWith(`${M}: `));
  assert.ok(lineOf(r, '888 days').startsWith(`${M}: `));
  lacks(r, '5,11,000'); lacks(r, '1717');
  has(r, ENDED(K, DAY));
  assert.ok(r.answer.computed.checks.length > 0 && r.answer.computed.checks.every(check => check.detail.startsWith(`${M}: `)), JSON.stringify(r.answer.computed));
} });
// Both policies here give a split of the bill, so a split shown for both together would be one policy's money under the other's name.
const copay = percent => fact('copay_percent', { bp: percent * 100 }, { status: 'reviewed_reference', tier: 'ida_wording' });
const splits = { M: [...PLAN.M, copay(19)], N: [...planned('N', 733000, 666, '2026-06-01', '2027-05-31'), copay(23)] };
test('F2 an ended policy left out, two running: each check names its policy and no split is given for both together', async () => { for (const held of both({ K: PLAN.K, ...splits })) {
  const r = await plan(held, 'I am planning knee surgery, how much will I pay?');
  assert.ok(lineOf(r, '7,33,000').startsWith(`${POLICIES.N.name}: `)); assert.ok(lineOf(r, '10,22,000').startsWith(`${M}: `)); lacks(r, '5,11,000');
  assert.equal(r.answer.computed.summary, null);
  for (const id of ['M', 'N']) {
    const one = await plan({ K: PLAN.K, [id]: splits[id] }, 'I am planning knee surgery, how much will I pay?');
    assert.ok(one.answer.computed.summary !== null, 'control: this policy alone gives a split');
  }
} });

const CLARIFY = { ...ENV, CHAT_CLARIFY_ENABLED: 'true' };
const dengue = id => `Dengue hospitalisation is covered up to Rs ${POLICIES[id].maternity}.`;
test('F3 a checklist card that shows an ended term carries its line; a left-out policy adds none', async () => {
  const kept = await ask(home({ K: [K0], M: [run] }, { mode: 'cite', env: CLARIFY, wording: dengue }), 'My father was hospitalised for dengue under my old policy, will the claim be paid?');
  assert.ok(kept.answer.card.clarifications, kept.text); has(kept, '11,000'); has(kept, ENDED(K, DAY));
  const plain = await ask(home({ K: [K0], M: [run] }, { mode: 'cite', env: CLARIFY, wording: dengue }), 'My father was hospitalised for dengue, will the claim be paid?');
  assert.ok(plain.answer.card.clarifications, plain.text); lacks(plain, '11,000'); lacks(plain, 'has ended'); lacks(plain, 'is not used'); has(plain, `${M}: `);
});

test('F4 a gap turn names the skipped file, also when nothing ended', async () => { for (const held of both({ K: [run], M: [run, sumOf('M')] })) {
  const ports = { held, question: 'What is my sum insured and is maternity covered?', siblings: SIB, reply: unsure };
  const r = await askPorts({ ...ports, clauseTexts: BOOKLET });
  has(r, 'I have answered only the sum insured here.'); lacks(r, REST); has(r, FILE); lacks(r, '9,900');
  const none = await askPorts({ ...ports, siblings: SIB.slice(1), clauseTexts: {} });
  has(none, `I have answered only the sum insured here. ${REST}`); lacks(none, 'A document you uploaded');
} });

const OLD = 'Is maternity covered, my policy ended?'; const KM = { K: [K0], M: [run] };
const texts = { 'doc_hold-k': mat('K'), 'doc_hold-m': mat('M') };
for (const [failing, name, seen, gone] of [['doc_hold-k', K, '22,000', '11,000'], ['doc_hold-m', M, '11,000', '22,000']]) test(`F5 a failed search of ${name} does not fail the turn`, async () => {
  const r = await askPorts({ held: KM, question: OLD, siblings: SIB, clauseTexts: texts, failing: [failing], reply: unsure });
  has(r, seen); lacks(r, gone); lacks(r, 'I have not read a line on this');
  has(r, `I could not search the documents for ${name} just now, so this answer may miss a line there. Please ask again in a few minutes.`);
});
test('F5 a failed search of the unlinked file is named, and with no search left the turn fails as before', async () => {
  const r = await askPorts({ held: KM, question: OLD, siblings: SIB, clauseTexts: texts, failing: ['doc_booklet'], reply: unsure });
  has(r, '11,000'); has(r, '22,000'); has(r, 'I could not search the documents for a file not linked to any policy just now');
  await assert.rejects(askPorts({ held: KM, question: OLD, siblings: SIB, clauseTexts: texts, failing: ['doc_hold-k', 'doc_hold-m'], reply: unsure }), /CHAT_TURN_FAILED/);
});

test('F6 per policy: its own clause, else its wording line, else no line read', async () => {
  const ports = { question: OLD, siblings: SIB.slice(1), clauseTexts: { 'doc_hold-m': 'Maternity own clause up to Rs 23,456.' }, wording: mat, reply: unsure };
  for (const held of both(KM)) {
    const r = await askPorts({ ...ports, held });
    assert.ok(lineOf(r, '11,000').startsWith(`${K}: `)); assert.ok(lineOf(r, '23,456').startsWith(`${M}: From your policy wording`)); lacks(r, '22,000');
    const ids = r.answer.card.sources.map(source => source.holdingId).sort();
    assert.deepEqual(ids, ['hold-k', 'hold-m'], JSON.stringify(r.answer.card.sources));
  }
  const three = await askPorts({ ...ports, held: { ...KM, N: [run] }, onlyWording: ['K'] });
  has(three, `${POLICIES.N.name}: I have not read a line on this in the insurer's wording for this policy yet.`);
});

test('F7 the rest line shows only when something else was asked', async () => {
  const premium = { K: [run, m('premium_total', 9119)], M: [run] };
  for (const [held, q] of [[premium, 'dono policy ka premium kitna hai?'], [premium, 'Tell me the total premium of both'], [{ K: [run, sumOf('K')], M: [run, sumOf('M')], N: [run] }, 'List the cover amount of all three.']]) lacks(await ask(home(held), q), 'I have answered only');
  has(await ask(home(premium), 'dono policy ka premium aur parking charges kitna hai?'), REST);
});

test('F8 a value line names its policy when it is the only one in scope beside an ended one', async () => {
  const held = { M: [run, sumOf('M'), limitOf('M')], K: [K0, sumOf('K')] };
  assert.equal((await ask(home(held), `What is the sum insured of ${M}?`)).text, `${M}: Sum insured: INR 10,00,000 (from your policy schedule).`);
  const verdict = await ask(home(held), `Is ambulance covered under ${M}?`);
  assert.ok(verdict.text.startsWith(`${M}: Depends - check with your insurer. Your ambulance cover is up to INR 2,500.`), verdict.text);
  assert.ok(verdict.answer.card.headline.startsWith(`${M}: `), verdict.answer.card.headline);
});
test('F8 with every policy running, or one policy, a value line has no name', async () => {
  for (const held of [{ M: [run, sumOf('M')], N: [run, sumOf('N')] }, { M: [run, sumOf('M')] }]) assert.equal((await ask(home(held), `What is the sum insured of ${M}?`)).text, 'Sum insured: INR 10,00,000 (from your policy schedule).');
});
const NUMBER = (i, task) => (task === 'chat_answer' ? said('It is covered up to Rs 22,000.', [lineIn(i, '22,000')]) : {});
test('F8 a model answer from one of two running policies names it beside an ended one, and is unchanged with none ended', async () => {
  const beside = await askPorts({ held: { M: [run], N: [run], K: [K0] }, question: 'Is maternity covered?', wording: mat, reply: NUMBER });
  assert.equal(beside.answer.answer_source, 'model'); assert.ok(beside.text.startsWith(`${M}: `), beside.text);
  const running = await askPorts({ held: { M: [run], N: [run] }, question: 'Is maternity covered?', wording: mat, reply: NUMBER });
  assert.equal(running.answer.answer_source, 'model'); lacks(running, M);
});
// The ended policy's document is in another case, so the booklet beside the two running ones is quoted: it belongs to neither.
const APART = { held: { K: [K0], M: [run], N: [run] }, cases: { 'doc_hold-k': 'c2' }, question: 'Is maternity covered?', siblings: ['doc_booklet', 'doc_hold-k', 'doc_hold-m', 'doc_hold-n'], clauseTexts: BOOKLET };
test('F8 a file linked to neither of two running policies is not put under one of them', async () => {
  const r = await askPorts({ ...APART, reply: () => ({}) });
  assert.ok(lineOf(r, '9,900').includes(`${UNLINKED_TAG}: `), r.text); assert.equal(r.answer.sources[0].holding_id, null);
  const cited = await askPorts({ ...APART, reply: (i, task) => (task === 'chat_answer' ? said('It is covered up to Rs 9,900.', [lineIn(i, '9,900')]) : {}) });
  assert.equal(cited.answer.answer_source, 'model', cited.text); assert.ok(cited.text.startsWith(`${UNLINKED_TAG}: `), cited.text); assert.equal(cited.answer.sources[0].holding_id, null);
  const beside = await askPorts({ ...APART, question: 'Is maternity and ambulance covered?', clauseTexts: { ...BOOKLET, 'doc_hold-m': amb('M') }, reply: () => ({}) });
  assert.ok(lineOf(beside, '9,900').includes(`${UNLINKED_TAG}: `), beside.text); assert.ok(lineOf(beside, '2,500').includes(`${M}: `), beside.text);
  const running = await askPorts({ ...APART, held: { M: [run], N: [run] }, reply: () => ({}) });
  lacks(running, UNLINKED_TAG); assert.equal(running.answer.sources[0].holding_id, 'hold-m');
  const database = { async many() { return [{ id: 'b', case_id: 'c' }, { id: 'k', case_id: 'c' }, { id: 'm', case_id: 'c' }]; } };
  const args = { database, householdId: 'h', citedDocumentIds: ['b'], documents: [{ documentId: 'k', holdingId: 'K' }, { documentId: 'm', holdingId: 'M' }] };
  assert.equal((await holdingsOfWordingDocuments({ ...args, linkedOnly: true })).get('b'), null); assert.equal((await holdingsOfWordingDocuments(args)).get('b'), 'K');
});

const RESTORED = id => `The sum insured is restored once in a policy year for hospital bills under plan ${id}.`;
const BILL = 'The hospital bill is Rs 18 lakh. Is the sum insured restored?';
const cites = (i, task) => (task === 'chat_answer' ? said('The sum insured is restored once in a policy year.', [lineIn(i, 'restored once')]) : {});
test('F11 the bill is not compared while a sum insured in scope is unread', async () => { for (const held of both({ K: [run], M: [run, sumOf('M')] })) {
  const r = await askPorts({ held, question: BILL, wording: RESTORED, reply: cites });
  lacks(r, 'above your sum insured'); has(r, 'What I have read on the sum insured, restoration and bonus of your policies:');
  has(r, `${K}: I have not read the sum insured for this policy yet.`); assert.ok(lineOf(r, '10,00,000').startsWith(`${M}: `));
} });
test('F12 a bill question with an ended policy left out keeps the running lines and the ended line', async () => { for (const held of both({ K: [K0, sumOf('K')], M: [run, sumOf('M')], N: [run, sumOf('N')] })) {
  const r = await askPorts({ held, question: BILL, wording: RESTORED, reply: cites });
  has(r, 'above your sum insured'); assert.ok(lineOf(r, '10,00,000').startsWith(`${M}: `)); assert.ok(lineOf(r, '7,00,000').startsWith(`${POLICIES.N.name}: `));
  lacks(r, '5,00,000'); has(r, `${K} is not used in this answer`);
} });

test('F13 the buttons of two open conflicts name their policies', async () => {
  const disputed = amounts => amounts.map(rupees => fact('sum_insured', { amountMinor: rupees * 100 }, { status: 'conflicting', alternatives: [{ amountMinor: rupees * 100 }] }));
  const open = id => [{ id: `c-${id}`, factKey: 'sum_insured', candidateFactIds: [`fact-hold-${id}-0`, `fact-hold-${id}-1`] }];
  const held = { K: [...disputed([111000, 222000]), run], M: [...disputed([333000, 444000]), run] };
  const conflictsByHolding = { 'hold-k': open('k'), 'hold-m': open('m') };
  const r = await ask(home({ ...held, S: [K0] }, { conflictsByHolding }), 'What is my sum insured?');
  assert.deepEqual(r.answer.card.choices.map(choice => choice.label), [`${K}: INR 1,11,000 (from your policy schedule)`, `${K}: INR 2,22,000 (from your policy schedule)`, `${M}: INR 3,33,000`, `${M}: INR 4,44,000`]);
  for (const unnamed of [held, { K: held.K }]) assert.equal((await ask(home(unnamed, { conflictsByHolding }), 'What is my sum insured?')).answer.card.choices[0].label, 'INR 1,11,000 (from your policy schedule)');
  const long = choiceLabel({ label: 'INR 1,11,000 (from your policy schedule)', tag: 'A very long plan name that no card label could ever hold whole', max: 60 });
  assert.ok(long.length <= 60 && long.endsWith(': INR 1,11,000'), long);
});

// F9: each row fails when the named condition is taken out.
test('F9 the wait of one named ended policy is worded by code', async () => {
  const listed = [{ id: 'row', holdingId: 'hold-k', memberId: 'm-self', state: 'confirmed', page: 1, insuredSince: null, listedConditions: null }];
  const household = { members: [{ id: 'm-self', relationship: 'self', display_name: 'Ravi Verma' }], rowsByHolding: { 'hold-k': listed }, memoryFacts: { async listCurrent() { return { facts: [] }; } } };
  for (const q of [`Was diabetes covered under ${K}?`, `What was the waiting period for pre-existing disease under ${K}?`]) {
    const r = await ask(home({ K: [K0, fact('waiting_ped', { days: 1111 })], M: [run] }, { mode: 'cite', household, env: { ...ENV, CHAT_PED_CONTEXT_ENABLED: 'true' } }), q);
    assert.ok(lineOf(r, '1111').startsWith(`${K}: `)); assert.equal(r.sent.filter(prompt => !prompt.includes('canonical_question')).length, 0, q);
  }
});
test('F9 a document of an ended policy is not taken for an unlinked file', async () => {
  const r = await askPorts({ held: KM, question: 'Is maternity covered?', siblings: SIB.slice(1), clauseTexts: { 'doc_hold-k': mat('K') }, reply: unsure });
  lacks(r, 'A document you uploaded');
});
test('F9 the three clauses are shared equally', async () => { for (const held of both({ K: [K0], M: [K0] })) {
  const many = Object.fromEntries(['cosmetic surgery', 'dental treatment', 'war injuries'].map((what, n) => [`doc_k${n}`, `Exclusions: expenses for ${what} are excluded and not covered.`]));
  const r = await askPorts({ held, linked: { K: Object.keys(many) }, question: 'What is not covered?', siblings: [...SIB.slice(1), ...Object.keys(many)], clauseTexts: { ...many, 'doc_hold-m': 'Exclusions: expenses for spectacles are excluded and not covered.' }, reply: unsure });
  has(r, 'spectacles'); assert.equal(r.text.split('\n').filter(line => line.includes(`${K}: Your policy wording excludes`)).length, 1, r.text);
} });
test('F2 no answer model runs on a planning question with an ended policy in scope', async () => {
  const chat = createOfflineChat(home(PLAN, { mode: 'cite' }));
  const { answer } = await chat.ask(`I am planning knee surgery under ${K}, how much will I pay?`, { procedure: { planned_date: '2027-02-01', estimated_cost_inr: 700000 } });
  assert.equal(chat.sent.filter(prompt => !prompt.includes('canonical_question')).length, 0, answer.answer);
  assert.ok(!answer.answer.includes('5,11,000'), answer.answer); assert.ok(answer.answer.includes(ENDED(K, DAY)), answer.answer);
});
test('F9 with every policy ended a one-word name still narrows as before', async () => {
  const r = await ask(home({ Z: [K0, limitOf('Z')], G: [K0, limitOf('G')] }), 'Is ambulance covered, Life one?');
  has(r, '4,500'); lacks(r, '5,500');
});
test('F9 a bill question with a gap keeps the bill reply, and a planning question keeps the planner reply', async () => {
  const bill = await askPorts({ held: { K: [run], M: [run, sumOf('M')] }, question: BILL, wording: RESTORED, reply: unsure });
  has(bill, 'What I have read on the sum insured'); assert.equal(bill.text.split('10,00,000').length, 2, bill.text);
  const r = await plan({ K: [run], M: PLAN.M }, 'I am planning knee surgery, is my sum insured enough?');
  has(r, '888 days'); assert.equal(r.text.split('10,22,000').length, 2, r.text);
});
test('F9 a gap turn says which policy has no clause', async () => {
  const r = await askPorts({ held: { K: [run], M: [run, sumOf('M')] }, question: 'What is my sum insured and is maternity covered?', siblings: SIB.slice(1), clauseTexts: { 'doc_hold-m': mat('M') }, reply: unsure });
  assert.ok(lineOf(r, '22,000').includes(`${M}: `)); has(r, `${K}: I have not read a line on this in the documents for this policy yet.`);
});
test('F9 insurer names leave the search text of a mixed turn', async () => {
  const calls = [];
  await askPorts({ held: KM, question: 'Was maternity covered in my old Quorel General policy?', siblings: SIB.slice(1), clauseTexts: {}, calls, reply: unsure });
  assert.ok(calls.length > 0 && calls.every(call => !/quorel/i.test(call.query)), JSON.stringify(calls));
});

// F14: a one-word plan name inside an everyday phrase ("day care", "home care") names no plan.
const tracedTo = r => [...r.exchanges[0].trace.holdingIds].sort();
const premium = rupees => m('premium_total', rupees);
test('F14 "day care" does not bring in the ended plan Day', async () => { for (const held of both({ V: [run], Y: [K0] })) {
  const r = await ask(home(held), 'What is the day care limit under Nova?');
  lacks(r, 'Day has ended'); lacks(r, 'Day is not used'); assert.deepEqual(tracedTo(r), ['hold-v']);
} });
test('F14 "my health care policy" does not bring in the ended plan Care', async () => { for (const held of both({ E: [run, premium(8228)], C: [K0, premium(9119)] })) {
  const r = await ask(home(held), 'What is the premium of Zenith, my health care policy?');
  assert.ok(lineOf(r, '8,228').startsWith('Zenith: '), r.text); lacks(r, '9,119'); lacks(r, 'Care has ended'); lacks(r, 'Care is not used');
} });
test('F14 "my health care policies" asks about both running plans beside an ended one', async () => { for (const held of both({ C: [run, premium(9119)], A: [run, premium(8228)], S: [K0] })) {
  const r = await ask(home(held), 'what is the premium for my health care policies');
  assert.ok(lineOf(r, '9,119').startsWith('Care: '), r.text); assert.ok(lineOf(r, '8,228').startsWith('Anchor: '), r.text);
} });
test('F14 "home care" does not hide that the ended plan is left out', async () => { for (const held of both({ H: [run], E: [K0] })) {
  has(await ask(home(held), 'Is home care covered?'), LEFT('Zenith', DAY, 'Home'));
} });
test('F14 "home care" is asked of both running plans, not of Home alone, beside an ended one', async () => { for (const held of both({ H: [run], V: [run], S: [K0] })) {
  const r = await ask(home(held), 'Is home care covered?');
  has(r, `This answer is about ${Object.keys(held).filter(id => id !== 'S').map(id => POLICIES[id].name).join(' and ')}.`);
} });
test('F14 "sum insured on Sathi" names the ended plan', async () => { for (const held of both({ T: [K0], B: [run, sumOf('B')] })) {
  const r = await ask(home(held), 'What was the sum insured on Sathi and what is it on Aaram?');
  has(r, 'Sathi: I have not read the sum insured for this policy yet.'); has(r, ENDED('Sathi', DAY)); assert.ok(lineOf(r, 'INR').startsWith('Aaram: Sum insured: '), r.text);
} });
test('F14 a plan named beside the everyday phrase still counts', async () => { for (const held of both({ C: [run], A: [run] })) {
  assert.deepEqual(tracedTo(await ask(home(held), 'What is the day care limit under Care?')), ['hold-c']);
} });

// The exit. A route that shows a term is named here whatever it does; a route added after the exit, or a second exit, fails.
test('SEAL the prefix comes from the evidence shown', () => {
  const tags = new Map([['a', 'Life'], ['b', 'Gold Plus']]);
  const of = (text, shown, extra = {}) => sealPrefix({ text, shown, tags, ...extra });
  const named = prefix => ({ prefix, failed: false, unnamed: false });
  for (const strict of [false, true]) {
    assert.deepEqual(of('Covered up to 5.', ['a'], { strict }), named('Life: '));
    assert.deepEqual(of('Life-saving drugs are covered.', ['a'], { strict }), named('Life: '));
    assert.deepEqual(of('Life: 5\nGold Plus: 6', ['a', 'b'], { strict }), named(''));
    assert.deepEqual(of('Covered.', [null], { strict }), named(`${UNLINKED_TAG}: `));
    assert.deepEqual(of('Not found.', [], { strict }), named(''));
  }
  assert.deepEqual(shownHoldings({ card: { sources: [{ holdingId: 'a' }] }, sources: [{ holding_id: 'b' }], usedFacts: [{ holdingId: 'a' }] }), ['a', 'b']);
});
const SEAL_TAGS = new Map([['a', 'Life'], ['b', 'Gold Plus']]);
const partly = strict => sealPrefix({ text: 'Gold Plus: 6\nand 5', shown: ['a', 'b'], tags: SEAL_TAGS, strict });
const claimed = strict => sealPrefix({ text: 'Up to 5.', shown: [], tags: SEAL_TAGS, found: true, strict });
test('SEAL some names missing, an ended policy in scope: not shown', () => assert.deepEqual(partly(true), { prefix: '', failed: true, unnamed: false }));
test('SEAL evidence claimed and none shown, an ended policy in scope: not shown', () => assert.deepEqual(claimed(true), { prefix: '', failed: true, unnamed: false }));
test('SEAL some names missing, no ended policy in scope: shown as it is and reported', () => {
  assert.deepEqual(partly(false), { prefix: '', failed: false, unnamed: true });
  assert.deepEqual(partly(undefined), partly(false));
});
test('SEAL evidence claimed and none shown, only running policies: shown and reported', () => {
  assert.deepEqual(claimed(false), { prefix: '', failed: false, unnamed: true });
  assert.deepEqual(claimed(undefined), claimed(false));
});
// A model answer whose text lacks a cited name is refused before the seal, by a plain substring check. A one-word plan name passes that check without
// naming the plan ("Life-saving"), and a correct sentence about the plan Life looks the same to the seal, so neither answer may be hidden,
// and no name goes in front: it could be put on the other policy's amount.
for (const text of ['Life-saving maternity care is covered up to Rs 44,000. Morvane Health Plus covers it up to Rs 22,000.', 'Life covers it up to Rs 44,000. Morvane Health Plus covers it up to Rs 22,000.']) {
  test(`SEAL two running policies, evidence of both, one name found, an ended one left out: shown as it is and logged: "${text}"`, async () => { for (const held of both({ Z: [run], M: [run], K: [K0] })) {
    const r = await askPorts({ held, question: 'Is maternity covered?', wording: mat, reply: (i, task) => (task === 'chat_answer' ? said(text, [lineIn(i, '22,000'), lineIn(i, '44,000')]) : {}) });
    assert.equal(r.answer.answer_source, 'model', r.text); assert.equal(r.answer.status, 'evidence_found');
    assert.deepEqual([...new Set(r.answer.sources.map(source => source.holding_id))].sort(), ['hold-m', 'hold-z']);
    assert.ok(r.text.startsWith(`Depends - check with your insurer. ${text.slice(0, -1)}`), r.text);
    has(r, '22,000'); has(r, '44,000');
    assert.deepEqual(r.logged.filter(event => /^chat_(?:policy_unnamed|answer_dropped)$/.test(event.event)), [{ event: 'chat_policy_unnamed', outcome: 'shown' }]);
    const running = await askPorts({ held: Object.fromEntries(Object.entries(held).filter(([id]) => id !== 'K')), question: 'Is maternity covered?', wording: mat, reply: (i, task) => (task === 'chat_answer' ? said(text, [lineIn(i, '22,000'), lineIn(i, '44,000')]) : {}) });
    assert.equal(running.logged.filter(event => event.event === 'chat_policy_unnamed').length, 0, 'every policy running: no naming check');
  } });
}
test('SEAL there is one exit, and nothing writes the answer after it', () => {
  const code = readFileSync(new URL('../src/backend/services/chat-v1-service.js', import.meta.url), 'utf8');
  const at = code.indexOf('// THE SEAL'); assert.ok(at > 0);
  const [before, after] = [code.slice(0, at), code.slice(at)];
  for (const out of ["emit('delta'", "emit('answer'", '.appendExchange(']) { assert.equal(before.split(out).length, 1, `${out} before the seal`); assert.equal(after.split(out).length, 2, `${out} must be called once`); }
  const rest = after.slice(after.indexOf('text = withCodeLines(text);') + 'text = withCodeLines(text);'.length, after.indexOf("emit('done'"));
  assert.match(after, /sealPrefix\(\{[^\n]*strict: endedInScope \}\)/, 'an ended policy in scope must keep the strict rule');
  assert.doesNotMatch(rest, /(?<![\w.])(?:text|guarded|sources|usedFacts|plan) = /);
});
