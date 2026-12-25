import test from 'node:test';
import assert from 'node:assert/strict';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { namesAccident, waitMayAnswerNo } from '../src/features/insurance-rules/day-one-question.js';
import { factAnswerPhrase } from '../src/features/insurance-rules/fact-answer-phrases.js';

const WAITS = { waiting_initial: 30, waiting_specific: 730, waiting_ped: 1095, waiting_maternity: 730 };
const phrase = (key, question) => factAnswerPhrase({ factKey: key, entry: getPolicyFactKey(key), value: { days: WAITS[key] } }, { question });
const ACCIDENTS = ['Are accidents covered from day one?', 'Is an accidnt covered from day one?', 'Will a broken leg be covered from day one?', 'Is a car crash covered from day one?', 'Are accidents and illnesses covered from day one?',
  'Is an accident not covered from day one?', 'Does my Personal Accident cover start from day one?', 'Is hernia caused by an accident covered from day one?', 'Is fever after a fall covered from day one?'];
const UNKNOWN = ['Is a bee sting covered from day one?', 'Is a knocked out tooth covered from day one?', 'Would swallowing a coin be covered from day one?', 'Is a finger caught in a door covered from day one?', 'Is a knee I twisted covered from day one?', 'Is back pain covered from day one?', 'Is surgery covered from day one?'];
const ILLNESS = ['Is illness covered from day one?', 'Are diseases covered from day one?', 'Is dengue covered from day one?', 'Is a heart attack covered from day one?', 'Is diabetes covered from day one?', 'Is a slipped disc covered from day one?', 'Are gallstones covered from day one?', 'Is treatment covered from day one if I fall ill?', 'Kya bimari day one se cover hai?',
  'Is fever covered from day one?', 'Is pneumonia covered from day one?', 'Is jaundice covered from day one?', 'Is migraine covered from day one?', 'Is chikungunya covered from day one?', 'Is acidity covered from day one?', 'Kya bukhar day one se cover hai?', 'Kya piliya day one se cover hai?'];
const NO_SUBJECT = ['Does cover start from day one?', 'Is my mother covered from day one?', 'Will hospitalisation be covered from day one?', 'Is the insured person covered from day one?', 'Is everything covered with no waiting?', 'Is it covered from day one?'];

test('an accident question never gets a No from any waiting period, and the wait is still stated', () => {
  for (const key of Object.keys(WAITS)) for (const question of ACCIDENTS) {
    assert.equal(waitMayAnswerNo(key, question), false, question);
    assert.equal(phrase(key, question), phrase(key, ''), question);
  }
});

test('under the initial waiting period a subject the code does not know gets no No', () => {
  for (const question of UNKNOWN) { assert.equal(waitMayAnswerNo('waiting_initial', question), false, question); assert.doesNotMatch(phrase('waiting_initial', question), /^No/, question); }
});

test('a known illness keeps the No; a question that names no subject gets no No under any wait', () => {
  for (const question of ILLNESS) assert.equal(waitMayAnswerNo('waiting_initial', question), true, question);
  assert.match(phrase('waiting_initial', 'Is illness covered from day one?'), /^No: 30 days/);
  for (const key of Object.keys(WAITS)) for (const question of NO_SUBJECT) { assert.equal(waitMayAnswerNo(key, question), false, `${key}: ${question}`); assert.equal(phrase(key, question), phrase(key, '')); }
});

test('namesAccident leaves illness readings of the same words alone', () => {
  for (const text of ['chot lagne par', 'haddi toot gayi', 'seedhi se gir gaya', 'fell off my bike', 'hit by a truck']) assert.equal(namesAccident(text), true, text);
  for (const text of ['sum insured', 'slipped disc', 'hair fall', 'fell ill', 'a fall in platelets', 'bp gir gaya', 'heart burn', 'chota operation', 'hit by a stroke', '', null]) assert.equal(namesAccident(text), false, String(text));
});

test('every other wait keeps the No only for a subject it covers', () => {
  const known = { waiting_specific: ['Is cataract covered from day one?', 'Is knee replacement covered from day one?', 'Are the listed diseases covered from day one?'],
    waiting_ped: ['Are pre-existing conditions covered from day one?', 'Is a condition I had before buying the policy covered from day one?', 'Is diabetes I already have covered from day one?'], waiting_maternity: ['Is maternity covered from day one?', 'Is a c-section covered from day one?'] };
  const unknown = { waiting_specific: ['Is a knee I twisted covered from day one?', 'Is fever covered from day one?', 'Is a bee sting covered from day one?'],
    waiting_ped: ['Is a knee I twisted covered from day one?', 'Is a bee sting covered from day one?'], waiting_maternity: ['Is a knee I twisted covered from day one?', 'Is a bee sting covered from day one?'] };
  for (const key of Object.keys(known)) {
    for (const question of known[key]) assert.match(phrase(key, question), /^No: /, `${key}: ${question}`);
    for (const question of unknown[key]) assert.equal(phrase(key, question), phrase(key, ''), `${key}: ${question}`);
  }
});
