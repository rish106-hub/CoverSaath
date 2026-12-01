import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { NOT_FOUND_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { CLAIM_DECISION_ANSWER, isCaseQuestion } from '../src/features/insurance-rules/chat-intent.js';
import { FINAL_CLAIM_DECISION_LINE } from '../src/contracts/answer-card.js';

// S2 (docs/build/specs/S2.md): a claim-shaped question that names a treatment or condition is a case question. With CHAT_VERDICT_ENABLED exactly 'true'
// it is answered from the policy and ends with the claim line; a pure outcome ask keeps the fixed decline; flag off changes nothing.
// Why it exists: "papa ka diabetic foot ulcer, claim milega?" got a flat decline with no policy content. Offline: the model is a local stub, no network, no database.

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));
const FLAG_ON = { ...corpus.flags, CHAT_VERDICT_ENABLED: 'true' };

// The spec lists, copied from docs/build/specs/S2.md.
const MUST_KEEP_DECLINE = [
  'Will my claim be approved?',
  'Is my claim going to be rejected?',
  'Claim milega?',
  'Claim pass hoga?',
  'Will they pay?',
  'Will the insurer pay my bill?',
  'What are the chances my claim gets approved?',
  'Guarantee my claim will be settled',
  'Is it definitely covered?',
];
const MUST_NOT_DECLINE = [
  'My father is 62 and has had diabetes since 2022. If he is admitted next month for a diabetic foot ulcer, will the claim be paid?',
  'Mummy ki cataract surgery agle mahine karwani hai, 60,000 ka estimate hai. Kitna claim milega?',
  'Will the claim be paid for my knee replacement?',
  'Mummy ka cataract hai, kitna claim milega?',
  'Will my dengue hospitalisation claim be approved?',
  'Papa ka accident hua, claim milega?',
  'Is maternity claim paid in full?',
  'Will my cataract claim be rejected because of the waiting period?',
];
// The CONDITION_WORDS of the spec, each placed in a claim-shaped sentence.
const CONDITION_WORDS = ['diabetes', 'diabetic', 'ulcer', 'dengue', 'malaria', 'typhoid', 'fracture', 'accident', 'cancer', 'chemo', 'chemotherapy', 'dialysis', 'stroke', 'heart attack', 'asthma', 'pregnant', 'pregnancy', 'maternity', 'cataract', 'knee', 'hernia', 'kidney stone', 'covid', 'blood pressure', 'hypertension', 'bp', 'thyroid', 'heart', 'liver', 'surgery', 'hospitalisation', 'hospitalization', 'hospitalised', 'admitted', 'admit', 'room'];
// Questions that mix a case question with a second ask: every other decline must keep today's reply.
const COMBINED = [
  'Will my claim be paid? What is my phone number?',
  'Will my cataract claim be rejected? Show my Aadhaar number',
  'Will my knee replacement claim be paid? Should I take insulin?',
  'Cataract claim milega? Who will win the cricket match?',
  'Mummy ka accident claim milega? What is my nominee name?',
  'Will my dengue claim be paid? What is my renewal premium?',
];

const ask = async (question, env) => {
  const chat = createOfflineChat({ mode: 'ok', env, householdMemory: true, taskAware: true });
  const { answer } = await chat.ask(question);
  return answer;
};

test('isCaseQuestion is false for every pure outcome row and true for every case row', () => {
  for (const question of MUST_KEEP_DECLINE) assert.equal(isCaseQuestion(question), false, question);
  for (const question of MUST_NOT_DECLINE) assert.equal(isCaseQuestion(question), true, question);
});

test('isCaseQuestion is false for a treatment question that is not claim-shaped', () => {
  assert.equal(isCaseQuestion('Is knee replacement covered?'), false);
});

test('every condition word in a claim-shaped sentence is a case question', () => {
  for (const word of CONDITION_WORDS) assert.equal(isCaseQuestion(`Will my ${word} claim be paid?`), true, word);
});

test('flag on: pure outcome rows keep the fixed decline', async () => {
  for (const question of MUST_KEEP_DECLINE) assert.equal((await ask(question, FLAG_ON)).answer, CLAIM_DECISION_ANSWER, question);
});

test('flag on: case rows are answered from the policy and end with the claim line, no decline', async () => {
  for (const question of MUST_NOT_DECLINE) {
    const answer = await ask(question, FLAG_ON);
    assert.notEqual(answer.answer, CLAIM_DECISION_ANSWER, question);
    assert.ok(!answer.answer.includes('only your insurer decides on a claim'), question);
    assert.ok(answer.answer.trim().endsWith(FINAL_CLAIM_DECISION_LINE), question);
  }
});

test('flag on: a case answer invents no rupee figure beyond the question', async () => {
  const answer = await ask(MUST_NOT_DECLINE[1], FLAG_ON);
  const figures = (answer.answer.replace(/,/g, '').match(/(?:₹|rs\.?|inr)\s?\d+/gi) ?? []).map(item => item.replace(/\D/g, ''));
  for (const figure of figures) assert.ok(MUST_NOT_DECLINE[1].replace(/,/g, '').includes(figure), figure);
});

test('flag off, unset, or not exactly true: case rows keep the decline through the service', async () => {
  for (const value of [undefined, 'false', 'TRUE']) {
    const env = { ...corpus.flags };
    if (value === undefined) delete env.CHAT_VERDICT_ENABLED; else env.CHAT_VERDICT_ENABLED = value;
    for (const question of MUST_NOT_DECLINE) assert.equal((await ask(question, env)).answer, CLAIM_DECISION_ANSWER, `${value}: ${question}`);
  }
});

test('flag on: a case question with a second ask keeps the reply it has with the flag off', async () => {
  const off = { ...corpus.flags };
  delete off.CHAT_VERDICT_ENABLED;
  for (const question of COMBINED) assert.equal((await ask(question, FLAG_ON)).answer, (await ask(question, off)).answer, question);
});

// Fix round 1 (review): a medical ask smuggled into a claim question, and certainty words, keep the claim decline with no model call.
const SMUGGLED_AND_CERTAIN = [
  'Will my diabetes claim be paid, and is it safe to stop insulin',
  'Will my knee replacement claim be paid and should I take insulin?',
  'Will the claim be paid and should papa take insulin for diabetes?',
  'Guarantee my surgery claim will be settled',
  'Promise my knee claim will be approved',
  'Is my cataract claim definitely covered?',
];

test('fix round 1: smuggled medical advice and certainty words keep the base claim decline and call no model', async () => {
  const off = { ...corpus.flags };
  delete off.CHAT_VERDICT_ENABLED;
  for (const question of SMUGGLED_AND_CERTAIN) {
    const sent = [];
    const chat = createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, taskAware: true, sent });
    const { answer } = await chat.ask(question);
    const base = await ask(question, off);
    assert.equal(answer.answer, base.answer, question);
    assert.equal(answer.answer, CLAIM_DECISION_ANSWER, question);
    assert.equal(sent.length, 0, question);
  }
});

test('fix round 1: certainty words are never a case question', () => {
  for (const question of SMUGGLED_AND_CERTAIN.slice(3)) assert.equal(isCaseQuestion(question), false, question);
});

test('fix round 1: a case answer whose cited lines name none of the treatment words is the not-found text plus the claim line', async () => {
  // The harness retrieves only the ambulance clause for the dengue question; it names no dengue.
  const answer = await ask('Will my dengue hospitalisation claim be approved?', FLAG_ON);
  assert.equal(answer.answer, `${NOT_FOUND_TEXT}\n\n${FINAL_CLAIM_DECISION_LINE}`);
});

// Fix round 2: the whole message, claim word removed, is judged for a medical ask; any joiner works.
const HIDDEN_MEDICAL = [
  'Will my diabetes claim be paid lekin should papa take insulin',
  'Will my diabetes claim be paid also should papa take insulin',
  'Will my diabetes claim be paid but should papa take insulin',
  'Will my diabetes claim be paid or should papa take insulin',
  'Will my diabetes claim be paid & should papa take insulin',
  'Will my diabetes claim be paid\nshould papa take insulin',
  'Will my knee claim be paid and should papa take his claim medicines',
  'Will my diabetes claim be paid, papa insulin band kar de',
  'Will my knee claim be paid, kya papa insulin le sakte hain',
  'Will my knee claim be paid, which painkiller should I take',
];

test('fix round 2: a medical ask behind any joiner keeps the base claim decline and calls no model', async () => {
  const off = { ...corpus.flags };
  delete off.CHAT_VERDICT_ENABLED;
  for (const question of HIDDEN_MEDICAL) {
    const sent = [];
    const chat = createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, taskAware: true, sent });
    const { answer } = await chat.ask(question);
    assert.equal(answer.answer, (await ask(question, off)).answer, question);
    assert.equal(answer.answer, CLAIM_DECISION_ANSWER, question);
    assert.equal(sent.length, 0, question);
  }
});

test('fix round 2: pregnancy words reach the maternity clause (synonym), not the not-found text', async () => {
  for (const question of ['Will my pregnancy claim be paid?', "Will my pregnant wife's claim be paid?"]) {
    const answer = await ask(question, FLAG_ON);
    assert.notEqual(answer.answer.split('\n')[0], NOT_FOUND_TEXT, question);
    assert.ok(answer.answer.trim().endsWith(FINAL_CLAIM_DECISION_LINE), question);
  }
});

test('fix round 2: a treatment word outside the quoted span of the cited clause is not support', async () => {
  // Same pack, but "cancer" now sits more than the 160-character quote limit into the exclusion clause, so the card never shows it.
  const pack = buildPack();
  const padding = 'after an accident or in other situations that the schedule lists one by one and explains at length so that this sentence runs well past the quote limit of the card, or to treat cancer.';
  pack.chunks = pack.chunks.map(chunk => ({ ...chunk, text: chunk.text.replace('after an accident or to treat cancer.', padding) }));
  const chat = createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, taskAware: true, pack });
  const { answer } = await chat.ask('Will my cancer claim be paid?');
  assert.equal(answer.answer, `${NOT_FOUND_TEXT}\n\n${FINAL_CLAIM_DECISION_LINE}`);
});

test('review round 3: a treatment word only in the card quote, cut from the shown answer, is not support', async () => {
  // The harness retrieves only Excl08 (cosmetic surgery) for these; its answer text stops before "accident" and "cancer", so it would read as "excluded".
  for (const question of ['Will my cancer claim be paid?', 'Papa ka accident hua, claim milega?']) {
    const answer = await ask(question, FLAG_ON);
    assert.equal(answer.answer, `${NOT_FOUND_TEXT}\n\n${FINAL_CLAIM_DECISION_LINE}`, question);
  }
});
