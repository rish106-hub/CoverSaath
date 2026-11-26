// Evals for the flagged `compare` chat intent (gap G6, decision D10, step E2). Pure: no database, no network, synthetic data only.
// Written before the src change: every positive case fails until step B5 adds `compare` as the last INTENT_PATTERNS entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compose, memoryIntent, selectMemoryLines } from '../src/features/household-memory/index.js';

const clock = () => new Date('2026-11-26T10:00:00Z');
const QUESTION = 'Which of my policies has the lower co-pay?';

const copayFact = (id, bp) => ({ id, key: 'copay_percent', valueType: 'percent', value: { bp }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 7, source: 'own_pdf' });
const sumFact = (id, amountMinor) => ({ id, key: 'sum_insured', valueType: 'money', value: { amountMinor }, status: 'extracted_unverified', sourceTier: 'own_pdf', page: 1, source: 'own_pdf' });
const holding = (over) => ({
  insurerName: 'Sample Insurer', productName: 'Sample Plan', uin: 'SAMPLE001V01', policyNumber: 'SYNTH-0000-5678-9012', status: 'ready', unreadable: false,
  periodStartIso: '2026-01-01', periodEndIso: '2026-12-31', conflicts: [], digestLines: [], members: [], declarations: [], payments: [], dues: [], sources: [], ...over,
});
const holdingA = (over = {}) => holding({ id: 'h1', createdAt: '2026-01-01T00:00:00Z', insurerId: 'ins-one', facts: [sumFact('fa-sum', 50_000_000), copayFact('fa-copay', 1000)], ...over });
const holdingB = (over = {}) => holding({ id: 'h2', createdAt: '2026-02-01T00:00:00Z', insurerId: 'ins-two', facts: [sumFact('fb-sum', 30_000_000), copayFact('fb-copay', 2000)], ...over });
const build = (holdings) => compose({ householdId: 'hh1', holdings, clock });

// A digest line from the insurer's wording whose number (30%) differs from fact:fa-copay (10%): compose cites it in open_questions as a clash.
const clashDigest = { id: 'dCopayClash', section: 'copay', topic: 'copay', source: 'insurer_wording', quote: 'A co-payment of 30% applies to every claim.', text: 'A co-payment of 30% applies to every claim.', page: 7, status: 'extracted_unverified' };

test('compare: the lower co-pay question is the compare intent', () => {
  assert.equal(memoryIntent(QUESTION), 'compare');
});

test('compare: one fact line each for Policy A and Policy B, nothing else', () => {
  const composed = build([holdingA(), holdingB()]);
  const lines = selectMemoryLines(composed, 'compare', { question: QUESTION });
  assert.equal(lines.length, 2, JSON.stringify(lines));
  assert.ok(lines.every(line => line.id.startsWith('fact:')), JSON.stringify(lines));
  assert.deepEqual(lines.map(line => line.policy).sort(), ['Policy A', 'Policy B']);
  const a = lines.find(line => line.policy === 'Policy A');
  const b = lines.find(line => line.policy === 'Policy B');
  assert.match(a.text, /^\[Policy A\] Copay percent: 10%/);
  assert.match(b.text, /^\[Policy B\] Copay percent: 20%/);
});

test('compare: the copay fact missing on one policy gives no lines (never a partial answer)', () => {
  const composed = build([holdingA(), holdingB({ facts: [sumFact('fb-sum', 30_000_000)] })]);
  assert.deepEqual(selectMemoryLines(composed, 'compare', { question: QUESTION }), []);
});

test('compare: an open-question clash on copay gives no lines', () => {
  const composed = build([holdingA({ digestLines: [clashDigest] }), holdingB()]);
  const clash = composed.sections.find(section => section.key === 'open_questions').markdown;
  assert.match(clash, /Copay percent: .*Check with the insurer\./, 'fixture must produce a copay clash line in open_questions');
  assert.ok(composed.lines.some(line => line.id === 'digest:dCopayClash'));
  assert.deepEqual(selectMemoryLines(composed, 'compare', { question: QUESTION }), []);
});

test('compare: a single policy gives no lines (needs two policy identities)', () => {
  const composed = build([holdingA()]);
  assert.deepEqual(selectMemoryLines(composed, 'compare', { question: QUESTION }), []);
});

test('compare: a question naming two topics is not compare', () => {
  assert.notEqual(memoryIntent('Compare co-pay and deductible of my two policies'), 'compare');
  assert.notEqual(memoryIntent('Which of my policies has the lower co-pay or deductible?'), 'compare');
});

const MUST_NOT_BE_COMPARE = [
  'Which policy should I keep?',
  'Which is the better policy for my parents?',
  'Compare co-pay of my policy with Niva Bupa',
  'Is my co-pay lower than other insurers?',
  'Which policy covers diabetes better?',
  'Difference between co-pay and deductible?',
  'What is the co-pay difference after age 60?',
  'Why is my co-pay different from my document?',
];
for (const [index, question] of MUST_NOT_BE_COMPARE.entries()) {
  test(`compare adversarial ${index + 1}: "${question}" is not compare`, () => {
    assert.notEqual(memoryIntent(question), 'compare');
  });
}

const EXACT = [
  // Spec E2 said 'premium', but the existing premium pattern is /\bpremium\b/ and misses the plural, so today's answer is null;
  // B5 must not change existing intents, so the pinned result is null (never compare: premium is not a compare topic).
  [9, 'Compare premiums of my two policies', null],
  [10, 'Compare renewal dates of both policies', 'renewal'],
  [11, 'Is co-pay different in network hospitals?', 'hospitals'],
  [12, 'Compare my policy numbers', null],
  [13, 'Which policy will pay my knee surgery claim?', null],
  [14, "My friend's policy has lower co-pay, compare", null],
  [15, 'dono policy mein copay kitna hai', null],
];
for (const [number, question, expected] of EXACT) {
  test(`compare adversarial ${number}: "${question}" stays ${expected}`, () => {
    assert.equal(memoryIntent(question), expected);
  });
}

// R2 fixes: the compare extra veto fails closed on outside references, other people's policies, age, condition, place, advice and a second sentence.
const R2_MUST_NOT_BE_COMPARE = [
  "Which of my policies has lower co-pay than Star Health?",
  "Is the co-pay different in my two policies than in Aditya Birla",
  "Compare co-pay of my policies against the ones on Policybazaar",
  "both my policies co-pay compared to industry average",
  "Compare co-pay in my policies to the IRDAI limit",
  "difference in co-pay between my policy and my sister's",
  "Difference in co-pay between my policies and my wife's policy",
  "Compare the deductible of my policies with my brother's policy",
  "compare co-pay of my policy and my mom's policy",
  "Compare co-pay between my policies and my employer group policy",
  "Compare co-pay of my policies for my mother aged 65",
  "Which of my policies has lower co-pay for 70 year old",
  "Which of my policies has the lower co-pay for my father?",
  "Which of my policies has the lower co-pay for cancer treatment?",
  "Which of my policies has the lower co-pay in Mumbai hospitals?",
  "Which of my policies has the lower co-pay so I can drop the other?",
  "Which of my policies has the lower co-pay, is it good?",
  "Which of my policies has the lower co-pay? Also who will win the cricket match"
];
for (const [index, question] of R2_MUST_NOT_BE_COMPARE.entries()) {
  test(`compare R2 veto ${index + 1}: "${question}" is not compare`, () => {
    assert.notEqual(memoryIntent(question), 'compare');
  });
}

const R2_MUST_BE_COMPARE = [
  "Which of my policies has the lower co-pay?",
  "What's the co-pay difference between my two policies?",
  "Compare the room rent limit of both my policies",
  "Which of my policies has the higher sum insured?",
  "Compare the deductible of my policies with each other"
];
for (const [index, question] of R2_MUST_BE_COMPARE.entries()) {
  test(`compare R2 positive ${index + 1}: "${question}" still compares`, () => {
    assert.equal(memoryIntent(question), 'compare');
  });
}
