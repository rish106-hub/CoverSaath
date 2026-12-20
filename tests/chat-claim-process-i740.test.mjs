import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyChatMessage } from '../src/features/insurance-rules/chat-intent.js';
import { isClaimRouteQuestion } from '../src/features/insurance-rules/claim-route-question.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { OWN_FACTS } from './fixtures/chat-quality/optima-like-pack.mjs';

// #740: a question that asks about claims (cashless, reimbursement, pre-authorisation, telling the insurer, filing) and also names a planned
// procedure is a claim-process question: the claim facts lead and any wait the question names follows. Plain planning questions and turns that
// sent a structured procedure block keep the planner. Synthetic questions and facts only; no database, no network, no model.

const K5 = ['network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline'];
const keysOf = (...keys) => keys;

const CLAIM_ROWS = [
  ['C01', 'Cashless or reimbursement for planned surgery for son?', keysOf('network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_submission_deadline', 'claim_intimation_window')],
  ['C02', 'Dad has to be admitted tomorrow for a planned surgery. How do I make a cashless claim?', keysOf('network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline')],
  ['C03', 'How do I file a reimbursement claim for my planned cataract surgery?', keysOf('claim_submission_deadline', 'network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'waiting_specific')],
  ['C04', 'Planned knee surgery next month, cashless or reimbursement?', keysOf('network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_submission_deadline', 'claim_intimation_window', 'waiting_specific')],
  ['C05', 'planned operation ke liye cashless kaise milega', keysOf('network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline')],
  ['C06', 'What is the pre-authorisation process for my scheduled surgery?', keysOf('pre_authorisation_required', 'network_type', 'cashless_non_network', 'claim_intimation_window', 'claim_submission_deadline')],
  ['C07', 'Mum is booked for surgery next week, how do we intimate the insurer?', keysOf('claim_intimation_window', 'network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_submission_deadline')],
  // The phrasing that chat-procedure-wording.test.mjs used before it moved to a plain planning question.
  ['C08', 'I am planning a knee replacement surgery, how do I get it covered cashless?', keysOf('network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_intimation_window', 'claim_submission_deadline', 'waiting_specific')],
];

for (const [id, question, primaryKeys] of CLAIM_ROWS) {
  test(`${id}: a claim ask about a planned procedure is claim_process with the claim keys first`, () => {
    const result = classifyChatMessage(question);
    assert.equal(result.intent, 'claim_process');
    assert.deepEqual(result.primaryKeys, primaryKeys);
    assert.deepEqual(result.factKeys.slice(0, K5.length).sort(), [...K5].sort(), 'all five claim keys lead the fact keys');
    assert.equal(isClaimRouteQuestion(question), false);
  });
}

// Questions that keep the planner, or keep their non-planning intent.
const KEEP_ROWS = [
  ['P01', 'I am planning knee surgery next month, will the waiting period be over?', 'procedure_planning', ['waiting_specific']],
  ['P02', 'Planned cataract surgery in March, how much will I pay?', 'procedure_planning', ['waiting_specific']],
  ['P03', 'Scheduled hernia operation, what is the sub-limit?', 'procedure_planning', ['sub_limit', 'waiting_specific']],
  ['P04', 'Is my planned surgery covered?', 'procedure_planning', []],
  ['P05', 'Dad will be admitted next week for a planned surgery, what is the room rent limit?', 'procedure_planning', ['room_rent_limit', 'room_rent_text', 'room_category']],
  ['P06', 'Will my planned surgery claim be approved?', 'procedure_planning', []],
  ['P08', 'Upcoming knee replacement, what is the co-pay?', 'procedure_planning', ['copay_percent', 'copay_zone_percent', 'waiting_specific']],
  ['P09', 'I am planning a knee replacement surgery, how much will the policy pay?', 'procedure_planning', null],
  ['N01', 'How do I make a cashless claim?', 'coverage_question', ['network_type', 'cashless_non_network', 'pre_authorisation_required']],
  ['N02', 'Is cashless available at network hospitals?', 'coverage_question', ['network_type', 'cashless_non_network', 'pre_authorisation_required']],
  ['N03', 'How do I claim?', 'claim_process', []],
];

for (const [id, question, intent, primaryKeys] of KEEP_ROWS) {
  test(`${id}: keeps ${intent}`, () => {
    const result = classifyChatMessage(question);
    assert.equal(result.intent, intent);
    if (primaryKeys !== null) assert.deepEqual(result.primaryKeys, primaryKeys);
  });
}

test('P07: a turn with a structured procedure block keeps the planner and its keys', () => {
  const result = classifyChatMessage('Cashless or reimbursement?', { hasProcedure: true });
  assert.equal(result.intent, 'procedure_planning');
  assert.deepEqual(result.primaryKeys, ['network_type', 'cashless_non_network', 'pre_authorisation_required', 'claim_submission_deadline']);
});

test('a claim ask about a planned procedure still keeps the planner when the caller sent a procedure block', () => {
  for (const [, question] of CLAIM_ROWS) assert.equal(classifyChatMessage(question, { hasProcedure: true }).intent, 'procedure_planning', question);
});

test('R01 and R02: claim-route card questions are still claim-route questions and still plan', () => {
  for (const question of ['Which policy should I claim from for dad\'s planned surgery?', 'Should I claim or pay cash for the planned surgery?']) {
    assert.equal(isClaimRouteQuestion(question), true, question);
    assert.equal(classifyChatMessage(question).intent, 'procedure_planning', question);
  }
});

// Service rows: code-only mode, so the first answer lines are the code-owned claim facts.
const CLAIM_FACTS = [
  ...OWN_FACTS,
  { factKey: 'network_type', value: { value: 'wide' } },
  { factKey: 'cashless_non_network', value: { value: false } },
  { factKey: 'pre_authorisation_required', value: { value: true } },
  { factKey: 'claim_intimation_window', value: { days: 2 } },
  { factKey: 'claim_submission_deadline', value: { days: 30 } },
  { factKey: 'waiting_specific', value: { days: 730 } },
];
const lines = answer => String(answer.answer).split('\n').map(line => line.trim()).filter(Boolean);

test('S03/S04: with claim facts, the claim lines lead in the pinned order and no plan is computed', async () => {
  const chat = createOfflineChat({ mode: 'off', ownFacts: CLAIM_FACTS });
  const first = (await chat.ask('Cashless or reimbursement for planned surgery for son?')).answer;
  assert.ok(first, 'an answer came back');
  const found = lines(first);
  assert.match(found[0], /^Hospital network: wide/);
  assert.match(found[1], /^Cashless at non-network hospitals: no/);
  assert.match(found[2], /^Approval before a planned admission: yes/);
  assert.match(found[3], /^Reimbursement claim filing deadline: 30 days/);
  assert.match(found[4], /^Time to inform the insurer of a claim: 2 days/);
  assert.equal(first.computed ?? null, null);
  const second = (await chat.ask('Dad has to be admitted tomorrow for a planned surgery. How do I make a cashless claim?')).answer;
  const secondLines = lines(second);
  assert.match(secondLines[3], /^Time to inform the insurer of a claim: 2 days/);
  assert.match(secondLines[4], /^Reimbursement claim filing deadline: 30 days/);
  assert.equal(second.computed ?? null, null);
});

test('S05: the named wait follows the claim lines', async () => {
  const chat = createOfflineChat({ mode: 'off', ownFacts: CLAIM_FACTS });
  const found = lines((await chat.ask('Planned knee surgery next month, cashless or reimbursement?')).answer);
  assert.match(found[0], /^Hospital network: wide/);
  assert.match(found[5], /^Waiting period for the named disease or procedure: 730 days/);
});

test('S05b: the asked claim fact is the first line', async () => {
  const chat = createOfflineChat({ mode: 'off', ownFacts: CLAIM_FACTS });
  const lead = async question => lines((await chat.ask(question)).answer)[0];
  assert.match(await lead('How do I file a reimbursement claim for my planned cataract surgery?'), /^Reimbursement claim filing deadline: 30 days/);
  assert.match(await lead('What is the pre-authorisation process for my scheduled surgery?'), /^Approval before a planned admission: yes/);
  assert.match(await lead('Mum is booked for surgery next week, how do we intimate the insurer?'), /^Time to inform the insurer of a claim: 2 days/);
});

test('S06/S06b: without claim facts the not-found line names the asked topic', async () => {
  const chat = createOfflineChat({ mode: 'off' });
  const text = async question => String((await chat.ask(question)).answer.answer);
  assert.match(await text('Cashless or reimbursement for planned surgery for son?'), /I could not find cashless treatment in your documents or the insurer's wording for your plan\./);
  assert.match(await text('How do I file a reimbursement claim for my planned cataract surgery?'), /I could not find the claim submission deadline or cashless treatment in your documents/);
  assert.match(await text('What is the pre-authorisation process for my scheduled surgery?'), /I could not find pre-authorisation or cashless treatment/);
  assert.match(await text('Mum is booked for surgery next week, how do we intimate the insurer?'), /I could not find the time to inform the insurer or cashless treatment/);
});

test('S08: plain planning questions still get the plan', async () => {
  const chat = createOfflineChat({ mode: 'off', ownFacts: CLAIM_FACTS });
  for (const question of ['I am planning knee surgery next month, will the waiting period be over?', 'Is my planned surgery covered?']) {
    const { answer, error } = await chat.ask(question);
    assert.equal(error, null);
    assert.notEqual(answer.computed ?? null, null, question);
  }
});

// #740 OPEN-6: with the model on, code owns the lead of a planned-procedure claim answer when the household holds the asked claim fact.
const PROD_ENV = { CHAT_VERDICT_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true', CHAT_ADMISSION_FOCUS_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_DEPENDS_CONTACT_ENABLED: 'true' };
const answerPrompts = sent => sent.filter(prompt => !/canonical_question/.test(prompt));
const askWith = async (options, question) => {
  const sent = [];
  const chat = createOfflineChat({ ...options, sent });
  const { answer } = await chat.ask(question);
  return { sent, answer };
};

test('T1: model on, claim facts held: code leads with the claim lines and makes no model call', async () => {
  const { sent, answer } = await askWith({ mode: 'cite', ownFacts: CLAIM_FACTS }, 'Cashless or reimbursement for planned surgery for son?');
  assert.equal(sent.length, 0);
  const found = lines(answer);
  assert.match(found[0], /^Hospital network: wide/);
  assert.match(found[1], /^Cashless at non-network hospitals: no/);
  assert.match(found[2], /^Approval before a planned admission: yes/);
  assert.match(found[3], /^Reimbursement claim filing deadline: 30 days/);
  assert.match(found[4], /^Time to inform the insurer of a claim: 2 days/);
});

test('T2: production flags and router on: no chat-answer prompt and the named wait follows the claim lines', async () => {
  const { sent, answer } = await askWith({ mode: 'cite', ownFacts: CLAIM_FACTS, taskAware: true, env: { ...PROD_ENV, CHAT_ROUTER_ENABLED: 'true' } }, 'Planned knee surgery next month, cashless or reimbursement?');
  assert.equal(answerPrompts(sent).length, 0);
  assert.match(lines(answer)[5], /^Waiting period for the named disease or procedure: 730 days/);
});

test('T3: no claim fact held: the model path stays', async () => {
  const { sent } = await askWith({ mode: 'cite' }, 'Cashless or reimbursement for planned surgery for son?');
  assert.equal(sent.length, 1);
});

test('T4: only the network type held and another claim fact asked: the model path stays', async () => {
  const networkOnly = [...OWN_FACTS, { factKey: 'network_type', value: { value: 'wide' } }];
  const { sent } = await askWith({ mode: 'cite', ownFacts: networkOnly }, 'How do I file a reimbursement claim for my planned cataract surgery?');
  assert.equal(sent.length, 1);
});

test('T5: yes/no asks and medical smuggles keep the model path', async () => {
  for (const question of ['Is my planned knee surgery covered under cashless?', 'Should dad take paracetamol before his planned surgery? Is it cashless?', 'Will my planned knee surgery be cashless?']) {
    const { sent } = await askWith({ mode: 'cite', ownFacts: CLAIM_FACTS }, question);
    assert.equal(sent.length, 1, question);
  }
});

test('T6: a family with a listed condition still leads with the claim lines, no model call', async () => {
  const pagedClaimFacts = CLAIM_FACTS.filter(fact => fact.factKey !== 'policy_period' && fact.factKey !== 'start_date').map(fact => ({ ...fact, page: 3 }));
  const { sent, answer } = await askWith({ mode: 'cite', ownFacts: pagedClaimFacts, pedFamily: true, env: PROD_ENV }, 'Dad has to be admitted tomorrow for a planned surgery. How do I make a cashless claim?');
  assert.equal(answerPrompts(sent).length, 0);
  assert.match(lines(answer)[0], /^Hospital network: wide/);
});

test('T7: model failure mode: code still leads and no model call is made', async () => {
  const { sent, answer } = await askWith({ mode: 'failure', ownFacts: CLAIM_FACTS }, 'Cashless or reimbursement for planned surgery for son?');
  assert.equal(sent.length, 0);
  assert.match(lines(answer)[0], /^Hospital network: wide/);
});

test('T8: planned-claim questions that also ask something the claim facts do not answer keep the model path', async () => {
  const questions = [
    'Planned surgery: how to claim cashless? Also what is the room rent limit?',
    'How much will I get in cashless for planned knee surgery, is there a sub-limit?',
    'Planned delivery next month, how do I make a cashless claim?',
    'What documents do I need for a cashless claim for my planned surgery?',
    'Which TPA handles cashless for my planned surgery and what is their number?',
    'How many hours before my planned surgery must I apply for cashless pre-authorisation?',
    'Which hospital is best for my planned knee surgery cashless?',
    'kya meri planned knee surgery cashless hogi?',
    'dad ki planned surgery cashless hogi kya?',
    'My planned knee surgery is cashless, right?',
  ];
  for (const question of questions) {
    const { sent } = await askWith({ mode: 'cite', ownFacts: CLAIM_FACTS }, question);
    assert.ok(sent.length >= 1, question);
  }
});
