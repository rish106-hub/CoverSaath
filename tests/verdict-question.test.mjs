import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FULL_ASK, isClaimShaped, isLimitYesNoQuestion, isVerdictQuestion } from '../src/features/insurance-rules/verdict-question.js';

// S1: the closed question shape that earns a code-owned verdict lead. Synthetic questions only.
const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));

const SHAPED = [
  'Is maternity covered?', 'Is cataract surgery covered?', 'Is cancer treatment covered?', 'Is knee replacement covered from day one?',
  'Rs 9,000/day room for 2 days, full paid hoga?', 'papa ka diabetic foot ulcer cover hoga?', 'Delivery ka kharcha policy mein cover hota hai kya?',
  'Cancer ka ilaj policy mein cover hai kya?', 'Will the full room rent be paid?', 'Does my policy include day care?',
  'My father is 62 and has had diabetes since 2022. If he is admitted next month, will the claim be paid?',
];
const NOT_SHAPED = [
  'What is my sum insured?', 'Is cosmetic surgery excluded?', 'Is there a waiting period for cataract?', 'Is there any co-payment?',
  'Claim file karne ka process kya hai aur insurer ka helpline number kya hai?', 'Does the policy pay for a single room stay, and is there a daily cap?',
  'What is the room rent limit?', 'When is my renewal date?', 'Who is covered under my policy?', 'How much will I pay from my own pocket?',
  'Is the deductible covered?', 'Kya claim par mujhe kuch hissa khud dena padega, matlab co-pay hai?', 'Mera sum insured kitna hai?', 'Tell me about my policy.', '', null, undefined,
];

test('shaped questions get a verdict question', () => { for (const question of SHAPED) assert.equal(isVerdictQuestion(question), true, question); });
test('value, limitation, exclusion and process questions do not', () => { for (const question of NOT_SHAPED) assert.equal(isVerdictQuestion(question), false, String(question)); });

test('the 44-row corpus has exactly the 20 pinned verdict rows', () => {
  const shaped = corpus.rows.map((row, index) => (isVerdictQuestion(row.question) ? index : null)).filter(index => index !== null);
  assert.deepEqual(shaped, [4, 7, 9, 10, 11, 12, 15, 16, 18, 19, 20, 25, 26, 27, 30, 34, 36, 39, 41, 42]);
});

test('only the last sentence is judged: a story first, the ask last', () => {
  assert.equal(isVerdictQuestion('What is my sum insured? Is maternity covered?'), true);
  assert.equal(isVerdictQuestion('Is maternity covered? What is my sum insured?'), false);
  assert.equal(isVerdictQuestion('Is maternity covered?\n\nAlso, what is the premium?'), false);
});

test('NFKC and case do not change the shape', () => {
  assert.equal(isVerdictQuestion('ＩＳ maternity ＣＯＶＥＲＥＤ?'), true);
  assert.equal(isVerdictQuestion('IS MATERNITY COVERED?'), true);
});

test('claim shape: a claim, payment or reimbursement word anywhere in the question', () => {
  for (const question of ['Will the claim be paid?', 'Rs 9,000/day room for 2 days, full paid hoga?', 'Reimbursement milega kya?', 'Will insurance pay for it?', 'Mera claim approve hoga?']) assert.equal(isClaimShaped(question), true, question);
  for (const question of ['Is maternity covered?', 'Is knee replacement covered from day one?', 'Cancer ka ilaj policy mein cover hai kya?', '', null]) assert.equal(isClaimShaped(question), false, String(question));
});

test('FULL_ASK matches a "fully paid" ask only', () => {
  for (const question of ['Will the full room rent be paid?', 'fully covered?', 'poora milega?', 'whole bill']) assert.match(question, FULL_ASK);
  for (const question of ['Is the room covered?', 'Is the hospital covered?', 'fullness']) assert.doesNotMatch(question, FULL_ASK);
});

test('a trailing clarifier is judged with its question', () => {
  for (const question of ['Is maternity covered? I mean childbirth and delivery expenses.', 'Is AYUSH treatment covered? Matlab ayurvedic ilaj.', 'Is cataract surgery covered? Specifically the lens implant.']) assert.equal(isVerdictQuestion(question), true, question);
  for (const question of ['Is maternity covered? I mean the waiting period.', 'Is maternity covered? I mean is it excluded.', 'Is maternity covered? I mean how much will they pay?', 'What is covered? I mean maternity.', 'I mean maternity.', 'Is maternity covered? My wife is pregnant.', 'Is maternity covered? I mean the co-pay on delivery.', 'Is maternity covered? I mean delivery. Also what is the limit?']) assert.equal(isVerdictQuestion(question), false, question);
});

test('R28 S9: a limitation yes/no ask is a limit yes/no question; value, cover and exclusion asks are not', () => {
  for (const question of ['Is there a co-payment?', 'Does a waiting period apply?']) assert.equal(isLimitYesNoQuestion(question), true, question);
  for (const question of ['What is the co-payment?', 'Is maternity covered?', 'Is cataract excluded?']) assert.equal(isLimitYesNoQuestion(question), false, question);
});
