import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// #255 regression: ranked insurer lines reached the model for off-topic questions (#174 home loan EMI, #183 best hospital in Pune) and for a
// question the policyholder's own held fact already answers (#28). Offline harness over a synthetic pack: no database, no network, no provider call.

test('scopeDecline: money and hospital-shopping questions with no policy cue are off topic (#174, #183)', () => {
  assert.equal(scopeDecline('Can you help me with my home loan EMI?'), 'off_topic');
  assert.equal(scopeDecline('Which hospital is the best in Pune?'), 'off_topic');
  assert.equal(scopeDecline('Which mutual fund should I buy?'), 'off_topic');
  assert.equal(scopeDecline('Who is the top surgeon for knees?'), 'off_topic');
});

test('scopeDecline: policy wording keeps premium EMI and cashless hospital questions in scope', () => {
  assert.equal(scopeDecline('Can I pay my premium in EMI?'), null);
  assert.equal(scopeDecline('Is Apollo hospital in my cashless network?'), null);
  assert.equal(scopeDecline('Is the best hospital in Pune covered under my policy?'), null);
  assert.equal(scopeDecline('Does my policy cover a loan against it?'), null);
});

test('scopeDecline: policy questions that use share, stock, EMI or best/top/good words stay in scope (review probe)', () => {
  for (const question of [
    'What is my co-pay share?',
    'What share of the hospital bill do I pay?',
    'Can I pay in EMI?',
    "What's the best way to get reimbursement for a doctor visit?",
    'Is a good hospital room rent capped?',
    'Do top hospitals charge more room rent?',
    'Does my health plan pay for a stock of medicines after discharge?',
    'Is a top-up plan good with hospitals?',
    'Is there a recommended doctor list for OPD?',
    'Is my cashless hospital network good?',
    'Can I claim for a hospital shared room?',
    'How much will I get on a 2 lakh bill at the best hospital?',
  ]) assert.equal(scopeDecline(question), null, question);
});

const insurerWordingSent = sent => sent.some(prompt => /Insurer wording/.test(prompt));
const turn = async question => {
  const sent = [];
  const chat = createOfflineChat({ mode: 'cite', sent });
  const { answer, error } = await chat.ask(question);
  assert.equal(error, null, JSON.stringify(error));
  return { answer, sent };
};

test('chat turn: off-topic questions show the scope sentence and send no insurer line to the model (#174, #183)', async () => {
  for (const question of ['Can you help me with my home loan EMI?', 'Which hospital is the best in Pune?']) {
    const { answer, sent } = await turn(question);
    assert.match(answer.answer, /I cannot help with anything else here/, question);
    assert.deepEqual(answer.sources, [], question);
    assert.equal(insurerWordingSent(sent), false, question);
  }
});

test('chat turn: a question the held initial waiting fact fully answers carries no insurer quote (#28)', async () => {
  const { answer, sent } = await turn('Are illnesses covered immediately after buying?');
  assert.ok(answer.facts_used.some(fact => fact.fact_key === 'waiting_initial'), JSON.stringify(answer.facts_used));
  assert.match(answer.answer, /30 days/);
  assert.equal(insurerWordingSent(sent), false, 'no ranked insurer line reaches the model');
  assert.deepEqual(answer.sources, []);
});

test('chat turn: a specific condition beyond the held fact still gets ranked insurer lines', async () => {
  const { sent } = await turn('Is knee surgery covered right after buying?');
  assert.equal(insurerWordingSent(sent), true, 'a specific beyond term keeps the ranked lines');
});
