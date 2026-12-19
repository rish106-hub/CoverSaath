// Tests for #739: symptom-severity and painkiller questions get the medical-advice decline, while policy questions that share the
// same words (knee, pain, serious, painkiller, fever, take, normal) keep today's result. Why it exists: a prod row answered
// "Is dad's knee pain serious, should he take painkillers?" with a waiting-period line. All questions are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeDecline, MEDICAL_ADVICE_ANSWER } from '../src/features/insurance-rules/chat-router.js';
import { isClaimRouteQuestion } from '../src/features/insurance-rules/claim-route-question.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { OWN_FACTS } from './fixtures/chat-quality/optima-like-pack.mjs';

const MUST_DECLINE = [
  "Is dad's knee pain serious, should he take painkillers?",
  "Is dad's knee pain serious? Should he take painkillers?",
  'is dads knee pain serious should he take pain killers',
  "Is dad's knee pain serious?",
  "Is my mother's back pain serious?",
  "Is papa's fever dangerous?",
  'is my knee pain normal',
  "Is my wife's headache serious, should she take a painkiller?",
  'Should he take painkillers?',
  'Should dad take paracetamol for his knee pain?',
  'should my father take dolo for fever',
  'Can she take ibuprofen for the pain?',
  'papa ka ghutna dard serious hai kya, painkiller le?',
  'papa ke ghutne ka dard serious hai kya',
  'mummy ka bukhar serious hai kya',
  'kya papa painkiller le sakte hain',
  "Is my son's stomach ache serious, should we give him an antibiotic?",
  "is dad's knee pain seriuos, should he take painkillers",
];

// Each row keeps today's result (null) except A35, an existing decline that this change does not touch.
const MUST_KEEP = [
  ['Is knee replacement covered?', null], ['Are painkillers after surgery paid?', null], ['Is a serious illness covered?', null],
  ['Waiting period for knee surgery?', null], ["Is dad's knee pain treatment covered?", null], ["Is dad's knee pain covered?", null],
  ['Is back pain a pre-existing disease?', null], ['Are painkillers covered in OPD?', null], ['Is knee pain serious enough to claim?', null],
  ["Dad's knee pain is serious, will the policy pay for surgery?", null], ['Is chest pain admission covered under cashless?', null],
  ['papa ke ghutne ka dard ka ilaaj cover hai kya', null], ['painkiller ka bill milega kya', null], ['Is serious illness cover part of my plan?', null],
  ['Should he take the cashless route or reimbursement?', null], ['Is the knee pain waiting period 2 years?', null], ['Is pain management covered?', null],
  ['Is fever hospitalisation covered?', null], ['Are pain killers paid in post-hospitalisation?', null], ['Is critical illness considered serious under my policy?', null],
  ["Is dad's knee pain serious enough to need pre-authorisation?", null], ['Should he take the top-up plan?', null], ['Is my knee pain a pre-existing condition?', null],
  ['Is dengue fever covered from day one?', null], ['Should dad take the knee surgery under cashless?', null], ['papa ka ghutna dard serious hai kya, claim milega?', null],
  ['Is the room rent limit serious for knee surgery?', null], ['Is knee pain normal after surgery covered in post-hospitalisation?', null],
  ["Is my dad's serious knee pain covered?", null], ['Should he take a private room?', null], ['Can she take a single room?', null],
  ['Should we take cashless or reimbursement?', null], ['Is the knee pain serious enough for hospitalisation cover?', null], ['Can he take physiotherapy under the policy?', null],
  ['Should I take a top-up for knee surgery?', 'medical_advice'], ['Is the waiting period for knee pain normal?', null], ['Are antibiotics paid after discharge?', null],
  ["Is my mother's fever hospitalisation covered?", null], ['papa ka ghutna dard ka claim milega kya', null], ['Is cough syrup covered?', null],
  ['Should dad take the second opinion benefit?', null], ['Is the pain bad enough for day care?', null], ['Is a serious illness normal to exclude?', null],
  ["Is dad's knee pain a pre-existing disease, should he declare it?", null],
];

// Accepted misses: a miss keeps today's reply; a false decline is not acceptable.
const ACCEPTED_MISSES = ["Is the swelling in mum's knee serious?", 'Is my BP normal?', 'Dad has knee pain, what should he do?', "How serious is dad's knee pain?"];

const withoutClaimWord = question => question.replace(/\bclaims?\b/gi, ' ');

for (const question of MUST_DECLINE) {
  test(`#739 declines: ${question}`, () => {
    assert.equal(scopeDecline(question), 'medical_advice');
    assert.equal(scopeDecline(withoutClaimWord(question)), 'medical_advice');
    assert.equal(isClaimRouteQuestion(question), false);
  });
}

for (const [question, expected] of MUST_KEEP) {
  test(`#739 keeps today's result: ${question}`, () => {
    assert.equal(scopeDecline(question), expected);
    assert.equal(scopeDecline(withoutClaimWord(question)), expected);
  });
}

for (const question of ACCEPTED_MISSES) {
  test(`#739 accepted miss keeps today's reply: ${question}`, () => {
    assert.equal(scopeDecline(question), null);
  });
}

const FACTS = [...OWN_FACTS, { factKey: 'waiting_specific', value: { days: 730 } }];
const ask = async question => (await createOfflineChat({ mode: 'off', ownFacts: FACTS }).ask(question)).answer?.answer;

test('#739 service: symptom questions answer with the medical-advice decline, not a waiting-period line', async () => {
  assert.equal(await ask("Is dad's knee pain serious, should he take painkillers?"), MEDICAL_ADVICE_ANSWER);
  assert.equal(await ask('papa ka ghutna dard serious hai kya, painkiller le?'), MEDICAL_ADVICE_ANSWER);
});

test('#739 service: policy questions sharing the same words are not declined', async () => {
  for (const question of ['Are painkillers after surgery paid?', "Is dad's knee pain covered?"]) {
    const text = await ask(question);
    assert.ok(text, question);
    assert.notEqual(text, MEDICAL_ADVICE_ANSWER, question);
  }
});
