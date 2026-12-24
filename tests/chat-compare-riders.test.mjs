// A8 (#844): compare questions keep the medical, product-advice and other-insurer declines their extra ask or unheld insurer needs.
// Pure checks on the router and the held-aware insurer helpers. Synthetic text only; no database, no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRiderDecline, isCompareShaped, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { heldCompareNames, mayNameComparedInsurer, unheldComparedInsurers } from '../src/features/insurance-rules/named-holding.js';

const MEDICAL = [
  'Compare cataract cover in both my policies and tell me if I should get the surgery now or wait.',
  'which of my two plans covers day care better, and do u think dialysis is better than a transplant for my father',
  'Compare maternity in Zentiva and Morvane and also is a C-section safer than normal delivery for me?',
  'dono policy me OPD compare karo aur batao bukhar ke liye kaunsi antibiotic lun',
  'dono plans compare karo, aur dawai kaunsi lun bukhar ke liye',
  'Compare room rent in my two policies\nshould papa take insulin or tablets',
  'dono policy ka co-pay compare karo lekin mummy ko surgery karwani chahiye ya nahi',
  'HDFC ERGO vs Star Health on maternity, but should we go for IVF first?',
  'compare my two policies for knee surgery - is knee replacement safer than physiotherapy for my mother?',
  // Fail-safe: a listed ask that is negated still declines (accepted cautious refusal).
  'Not asking whether I should get the surgery, just compare cataract cover in both my plans',
];
const ADVICE = [
  'Compare the co-pay in my two policies and tell me which one I should drop.',
  'which of mine has better room rent? also suggest if i should buy a super top up or switch insurer',
  'Compare both my plans. Which one would you recommend?',
  'dono policy compare karke batao kaunsi policy band karu',
];
const ANSWERED = [
  'Compare the room rent limit in my two policies.',
  'compare cataract and knee replacement cover in both my policies',
  'dialysis vs chemotherapy cover: which of my policies is better?',
  "I'm not asking for medical advice, just compare dialysis cover in both my policies.",
  'compare home care and day care treatment in both my policies',
  'Is my Zentiva Care Shield better than my Morvane plan for OPD?',
  'compare claim documents for my two policies, which bills should I keep?',
  'which of my policies is safer for me if I travel abroad?',
  'compare both my policies, which is best for maternity',
  'which of my two plans is better for cataract',
  'which of my plans covers the surgery better, and should I get it done cashless or reimbursement?',
  'Meri dono policy me room rent limit kitni hai, compare karke batao',
  // Not compare-shaped: the riders never read it.
  'Both my parents had Acko earlier, are they covered now?',
];

test('a compare with a treatment-decision or medicine ask gets the medical decline', () => {
  for (const q of MEDICAL) assert.equal(scopeDecline(q), 'medical_advice', q);
});

test('a compare with a buy, drop, switch or recommend ask gets the product-advice decline', () => {
  for (const q of ADVICE) assert.equal(scopeDecline(q), 'product_advice', q);
});

test('a compare whose only disease or procedure words are cover topics is not declined', () => {
  for (const q of ANSWERED) assert.equal(scopeDecline(q), null, q);
});

test('the riders read only compare-shaped messages', () => {
  assert.equal(isCompareShaped('Both my parents had Acko earlier, are they covered now?'), false);
  assert.equal(isCompareShaped('my two policies, how do they stack up on co-pay'), true);
  assert.equal(compareRiderDecline('should I get the surgery now or wait'), null);
});

test('the riders never lift or replace a decline that is not other-insurer or off-topic', () => {
  // Today's whole-question medical decline is kept as it is.
  assert.equal(scopeDecline('Should I delay the surgery?'), 'medical_advice');
  // A compare naming a listed insurer with a medical ask gets the medical decline, which ranks above the insurer decline.
  assert.equal(scopeDecline('Can you compare hip cover in my HDFC ERGO and Star Health policies? I am torn on whether he should get the hip replacement at all.'), 'medical_advice');
  assert.equal(scopeDecline('Compare restoration benefit across my policies, also should I cancel the Star Health policy?'), 'product_advice');
  // Without an ask the existing other-insurer decline is unchanged.
  assert.equal(scopeDecline('Compare my policy with ICICI Lombard.'), 'other_insurer');
});

const names = entries => new Map(entries.map(([id, insurerName, productName]) => [id, { insurerName, productName }]));
const V2 = heldCompareNames({ holdingIds: ['h1', 'h2'], names: names([['h1', 'HDFC ERGO General Insurance', 'Zentiva Care Shield'], ['h2', 'Star Health and Allied Insurance', 'Morvane Health Plus']]) });
const CARE = heldCompareNames({ holdingIds: ['h1', 'h2'], names: names([['h1', 'Care Health Insurance Limited', 'Zentiva Care Shield'], ['h2', 'Go Digit General Insurance Limited', 'Morvane Health Plus']]) });

test('held names are null when any holding has no insurer name, so the check stays off', () => {
  assert.equal(heldCompareNames({ holdingIds: ['h1', 'h2'], names: names([['h1', 'HDFC ERGO', 'Zentiva Care Shield']]) }), null);
  assert.equal(heldCompareNames({ holdingIds: [], names: new Map() }), null);
  assert.deepEqual(unheldComparedInsurers({ message: 'Zentiva Care Shield vs Acko, which has less co-pay?', held: null }), []);
});

test('a compare naming an insurer the household does not hold is found; a held insurer never counts as other', () => {
  assert.equal(unheldComparedInsurers({ message: 'Zentiva Care Shield vs Acko, which has less co-pay?', held: V2 }).length, 1);
  assert.equal(unheldComparedInsurers({ message: 'compare star health waiting period with Care insurance', held: V2 }).length, 1);
  assert.equal(unheldComparedInsurers({ message: 'Compare co-pay in my HDFC ERGO, Star Health and Go Digit policies', held: V2 }).length, 1);
  assert.deepEqual(unheldComparedInsurers({ message: 'HDFC ERGO vs Star Health room rent', held: V2 }), []);
  assert.deepEqual(unheldComparedInsurers({ message: 'Care Supreme vs Go Digit room rent', held: CARE }), []);
  assert.deepEqual(unheldComparedInsurers({ message: 'Digit Insurance vs my Zentiva Care Shield co-pay', held: CARE }), []);
  assert.equal(unheldComparedInsurers({ message: 'Acko vs Go Digit co-pay, which is lower?', held: CARE }).length, 1);
});

test('bare "care" and a held plan name holding "Care" are never read as an insurer', () => {
  assert.deepEqual(unheldComparedInsurers({ message: 'compare day care cover in my two policies', held: V2 }), []);
  assert.deepEqual(unheldComparedInsurers({ message: 'ambulance cover - Zentiva Care Shield vs Morvane Health Plus', held: V2 }), []);
  assert.deepEqual(unheldComparedInsurers({ message: 'sum insured restore - my zentiva, my morvane and the Care plan, which is best', held: V2 }), []);
  assert.equal(mayNameComparedInsurer('compare home care and day care treatment in both my policies'), false);
  assert.equal(mayNameComparedInsurer('compare day care cover in my two policies with Care Health'), true);
  assert.equal(mayNameComparedInsurer('Both my parents had Acko earlier, are they covered now?'), false);
});

test('review round 2: treatment-vs-treatment, claim papers, renewal and a past insurer', () => {
  // A compare besides the treatment choice declines; "better than" as the only cue stays today's policy question.
  assert.equal(scopeDecline('Compare dialysis cover in both my policies, and is dialysis better than a transplant?'), 'medical_advice');
  assert.equal(scopeDecline('is surgery better than daycare'), null);
  assert.equal(scopeDecline('Compare both my policies: is dialysis better than transplant cover?'), null);
  // Claim papers are never a policy object; a policy object still is.
  assert.equal(scopeDecline('Compare claim documents for my two policies, should I keep both bills?'), null);
  assert.equal(scopeDecline('Compare claim documents for my two policies, should I keep this discharge summary?'), null);
  assert.equal(scopeDecline('Compare co-pay in my two policies, should I keep both policies?'), 'product_advice');
  assert.equal(scopeDecline('dono policy compare karo, should I drop one lekin refund milega?'), 'product_advice');
  assert.equal(scopeDecline('Compare the renewal dates of my two policies, which one should I renew first?'), null);
  // "ported from Acko" names a past insurer; a second mention of it is a compare with it.
  assert.deepEqual(unheldComparedInsurers({ message: 'I ported from Acko to HDFC ERGO last year, is my waiting period shorter now?', held: V2 }), []);
  assert.equal(unheldComparedInsurers({ message: "I moved from Acko to HDFC ERGO, is my HDFC ERGO room rent better than Acko's?", held: V2 }).length, 1);
});

test('the riders give the same answer on repeated calls (no regex state carried between messages)', () => {
  const q = 'Compare dialysis cover in both my policies, and is dialysis better than a transplant?';
  for (let i = 0; i < 3; i += 1) assert.equal(compareRiderDecline(q), 'medical_advice');
});
