import test from 'node:test';
import assert from 'node:assert/strict';
import { NOMINEE_ANSWER, OPTIONAL_COVERS_ANSWER, PAYOUT_CALC_ANSWER, classifyChatMessage, isNomineeQuestion, isOptionalCoversQuestion, isPayoutCalcQuestion, schedulePointerAnswer } from '../src/features/insurance-rules/chat-intent.js';

// B2: lay phrasings for sum insured and the first waiting period. Synthetic questions, no database.
const primary = q => classifyChatMessage(q).primaryKeys;

test('B2: "how much cover" maps to sum insured', () => {
  assert.deepEqual(primary('How much cover do I have?'), ['sum_insured']);
  assert.deepEqual(primary('Please tell me: how much cover do I have?'), ['sum_insured']);
  assert.deepEqual(primary('What is my total cover?'), ['sum_insured']);
});

test('B2: "first waiting period" maps to the initial waiting period only', () => {
  assert.deepEqual(primary('How long is the first waiting period?'), ['waiting_initial']);
  assert.deepEqual(primary('What is the initial period?'), ['waiting_initial']);
});

test('B2 negative controls: existing rules unchanged', () => {
  assert.equal(primary('How much cover for cataract?').includes('sum_insured'), false);
  assert.equal(primary('How much cover is left after a claim, is it restored?').includes('sum_insured'), false);
  assert.ok(primary('How much cover is left after a claim, is it restored?').includes('restoration_available'));
  assert.deepEqual(primary('What are the waiting periods?'), ['waiting_initial', 'waiting_ped', 'waiting_specific']);
  assert.equal(primary('How much do I pay as premium?').includes('sum_insured'), false);
  assert.ok(primary('How much do I pay as premium?').includes('premium_total'));
});

test('review fixes: total cover for X, initial period of hospitalization, advice question', () => {
  assert.equal(primary('total cover for room rent').includes('sum_insured'), false);
  assert.ok(primary('total cover for room rent').includes('room_rent_limit') || primary('total cover for room rent').length > 0);
  assert.deepEqual(primary('what is the total coverage'), ['sum_insured']);
  assert.equal(primary('What is the initial period of hospitalization?').includes('waiting_initial'), false);
  assert.equal(primary('How much insurance do I need?').includes('sum_insured'), false);
  assert.equal(primary('How much insurance should we need?').includes('sum_insured'), false);
  assert.deepEqual(primary('how much insurance cover do I get'), ['sum_insured']);
});

test('period and start-date phrasings map to the policy-period keys', () => {
  for (const question of ['Till when am I covered?', 'Until when is my policy valid?', 'When does the policy year start?', 'What is the start date of my policy?']) {
    const keys = primary(question);
    assert.equal(keys.includes('policy_period'), true, question);
    assert.equal(keys.includes('end_date'), true, question);
  }
  assert.equal(primary('What is the start date of my policy?').includes('start_date'), true);
});

test('pointer intents: detectors match their questions only', () => {
  assert.equal(isNomineeQuestion('Who is my nominee?'), true);
  assert.equal(isOptionalCoversQuestion('Which optional covers are active?'), true);
  assert.equal(isOptionalCoversQuestion('what add-ons are on my policy'), true);
  assert.equal(isPayoutCalcQuestion('Calculate how much I get for a 3 lakh bill'), true);
  assert.equal(schedulePointerAnswer('Who is my nominee?'), NOMINEE_ANSWER);
  assert.equal(schedulePointerAnswer('Which optional covers are active?'), OPTIONAL_COVERS_ANSWER);
  assert.equal(schedulePointerAnswer('Calculate how much I get for a 3 lakh bill'), PAYOUT_CALC_ANSWER);
  for (const answer of [NOMINEE_ANSWER, OPTIONAL_COVERS_ANSWER, PAYOUT_CALC_ANSWER]) assert.match(answer, /schedule/);
});

test('pointer intents: negative controls are not caught', () => {
  for (const question of ['Is cataract covered?', 'What is my sum insured?', 'How much is the room rent limit?']) {
    assert.equal(isNomineeQuestion(question) || isOptionalCoversQuestion(question) || isPayoutCalcQuestion(question), false, question);
    assert.equal(schedulePointerAnswer(question), null, question);
  }
});

test('fix round: nominee is lookup-only', () => {
  for (const question of ['Who is my nominee?', "Who's the nominee?", 'What is the name of my nominee?', 'my nominee']) assert.equal(isNomineeQuestion(question), true, question);
  for (const question of ['is nominee change allowed after claim', 'can I change my nominee', 'is the nominee paid if insured dies', 'how do I add a nominee']) assert.equal(isNomineeQuestion(question), false, question);
});

test('fix round: optional covers only possessive or active phrasings, and not a named topic', () => {
  for (const question of ['Which optional covers are active on my policy?', 'Which add-ons are active?', 'what add-ons did I opt for', 'Which optional covers are active?']) assert.equal(isOptionalCoversQuestion(question), true, question);
  for (const question of ['is optional cover for maternity available', 'Is opd an optional cover', 'what optional benefits does the policy offer']) assert.equal(isOptionalCoversQuestion(question), false, question);
});

test('fix round: payout maths is not caught when a topic is named', () => {
  assert.equal(isPayoutCalcQuestion('Calculate how much I get for a 3 lakh bill'), true);
  for (const question of ['how much will I get as no claim bonus amount', 'calculate how much room rent is payable on a claim', 'calculate co-pay on a 2 lakh claim']) assert.equal(isPayoutCalcQuestion(question), false, question);
});

test('fix round: widened period words yield to a named topic', () => {
  for (const question of ['start date of maternity cover', 'till when is pre-existing disease waiting', 'does the waiting period commence from policy start date']) assert.equal(primary(question).includes('policy_period'), false, question);
  const keys = primary('Till when am I covered?');
  assert.equal(keys.indexOf('end_date') < keys.indexOf('start_date'), true);
});

test('polish: possessive add-ons mid-sentence is not a pointer, sentence-start forms are', () => {
  assert.equal(isOptionalCoversQuestion('Does my policy cover my add-ons for OPD?'), false);
  for (const question of ['my add-ons', 'what are my add-ons?']) assert.equal(isOptionalCoversQuestion(question), true, question);
});

test('polish: a waiting question about renewal keeps waiting keys and drops period keys', () => {
  const keys = primary('does the waiting period reset on renewal');
  assert.equal(keys.includes('waiting_initial'), true);
  for (const key of ['renewal_date', 'end_date', 'policy_period', 'start_date']) assert.equal(keys.includes(key), false, key);
});

test('polish: detectors stay fast on long hostile input', () => {
  for (const input of ['a'.repeat(20000) + '?', 'my nominee ' + ' '.repeat(20000) + 'x']) {
    for (const detector of [isNomineeQuestion, isOptionalCoversQuestion, isPayoutCalcQuestion]) {
      const startedAt = performance.now();
      detector(input);
      assert.equal(performance.now() - startedAt < 50, true, detector.name);
    }
  }
});
