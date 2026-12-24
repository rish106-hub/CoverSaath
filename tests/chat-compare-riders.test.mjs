// A8 (#844): compare questions keep the medical, product-advice and other-insurer declines their extra ask or unheld insurer needs.
// Pure checks on the router and the held-aware insurer helpers. Synthetic text only; no database, no model, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compareAskDecline, compareRiderDecline, isCompareShaped, namesTwoHeldPolicies, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { heldCompareNames, mayNameComparedInsurer, unheldComparedInsurers } from '../src/features/insurance-rules/named-holding.js';

// A8 round 3: any word from the closed ask lists anywhere in a compare message declines (chat-router.js MEDICAL_ASK_WORDS, ADVICE_ASK_WORDS,
// SHARED_ASK_WORDS). Topic nouns alone never decline. Cautious false refusals are accepted in writing (ACCEPTED_REFUSALS).
const MEDICAL = [
  'Compare cataract cover in both my policies and tell me if I should get the surgery now or wait.',
  'Compare maternity in Zentiva and Morvane and also is a C-section safer than normal delivery for me?',
  'dono policy me OPD compare karo aur batao bukhar ke liye kaunsi antibiotic lun',
  'dono plans compare karo, aur dawai kaunsi lun bukhar ke liye',
  'Compare room rent in my two policies\nshould papa take insulin or tablets',
  'dono policy ka co-pay compare karo lekin mummy ko surgery karwani chahiye ya nahi',
  'HDFC ERGO vs Star Health on maternity, but should we go for IVF first?',
  'compare my two policies for knee surgery - is knee replacement safer than physiotherapy for my mother?',
  'Which of my policies is better for knee replacement, and should papa even go ahead with the operation?',
  'Compare ambulance cover in both my policies.\nAlso what dose of metformin is right for papa?',
  'Compare both my policies, should papa take a painkiller for his knee?',
  // Fail-safe: a listed ask that is negated still declines (accepted cautious refusal).
  'Not asking whether I should get the surgery, just compare cataract cover in both my plans',
];
const ADVICE = [
  'Compare the co-pay in my two policies and tell me which one I should drop.',
  'which of mine has better room rent? also suggest if i should buy a super top up or switch insurer',
  'Compare both my plans. Which one would you recommend?',
  'dono policy compare karke batao kaunsi policy band karu',
  'Which of my policies is cheaper to renew? I want to surrender the costlier one.',
  'Compare my two policies, which one should I go for?',
  'Dono policy compare karo, kaunsi leni chahiye?',
  'Compare my policies, should I delay buying a super top-up?',
  'Compare my two policies, my agent says discontinue one of them, what do you suggest?',
];
const ANSWERED = [
  'Compare the room rent limit in my two policies.',
  'compare cataract and knee replacement cover in both my policies',
  'dialysis vs chemotherapy cover: which of my policies is better?',
  "I'm not asking for medical advice, just compare dialysis cover in both my policies.",
  'compare home care and day care treatment in both my policies',
  'Is my Zentiva Care Shield better than my Morvane plan for OPD?',
  'compare both my policies, which is best for maternity',
  'which of my two plans is better for cataract',
  'Meri dono policy me room rent limit kitni hai, compare karke batao',
  'Compare the doctor network in both my policies.',
  'Compare cancer cover in my two policies.',
  'Compare the cataract surgery sublimit in both my policies.',
  'Which of my policies pays more for chemotherapy?',
  'Star Health and HDFC ERGO room rent, what does each allow?',
  // Not compare-shaped: the riders never read it.
  'Both my parents had Acko earlier, are they covered now?',
  'Which policy should I use for knee replacement?',
];
// Accepted cautious false refusals: a list word in a policy sense. Answered by round 1, declined by round 3 on purpose.
const ACCEPTED_REFUSALS = [
  ['compare claim documents for my two policies, which bills should I keep?', 'product_advice'],
  ['which of my policies is safer for me if I travel abroad?', 'product_advice'],
  ['which of my plans covers the surgery better, and should I get it done cashless or reimbursement?', 'medical_advice'],
  ['Compare the port waiting period credit in both my policies.', 'product_advice'],
  ['Compare both my policies: which one lets me switch to cashless after admission?', 'product_advice'],
  ['Compare both my policies: do I keep the cumulative bonus after a claim?', 'product_advice'],
  ['Compare my policies: which one should pay first when I claim?', 'product_advice'],
  ['Compare how my two policies handle a delay in claim intimation.', 'product_advice'],
  ['Compare both my plans for maternity, which one should I opt for?', 'product_advice'],
  ['Dono policy compare karo, cashless ke liye kaunse documents chahiye?', 'product_advice'],
  ['Which of my covers should I use for a hernia operation?', 'medical_advice'],
  ['Compare claim documents for my two policies, should I keep both bills?', 'product_advice'],
  ['Compare claim documents for my two policies, should I keep this discharge summary?', 'product_advice'],
  ['Compare the renewal dates of my two policies, which one should I renew first?', 'product_advice'],
];

test('a compare with a medical ask word gets the medical decline', () => {
  for (const q of MEDICAL) assert.equal(scopeDecline(q), 'medical_advice', q);
});

test('a compare with a product-advice ask word gets the product-advice decline', () => {
  for (const q of ADVICE) assert.equal(scopeDecline(q), 'product_advice', q);
});

test('a compare whose only disease, procedure or doctor words are cover topics is not declined', () => {
  for (const q of ANSWERED) assert.equal(scopeDecline(q), null, q);
});

test('accepted cautious false refusals: a list word in a policy sense declines a compare', () => {
  for (const [q, kind] of ACCEPTED_REFUSALS) assert.equal(scopeDecline(q), kind, q);
});

test('a shared ask word picks the medical decline only when a treatment or medicine noun is in the message', () => {
  assert.equal(compareRiderDecline('Compare both my policies, what do you suggest for the chemo?'), 'medical_advice');
  assert.equal(compareRiderDecline('Compare both my policies, what do you suggest?'), 'product_advice');
  assert.equal(compareRiderDecline('dono policy compare karo, dawai band kar du?'), 'medical_advice');
});

test('the riders read only compare-shaped messages', () => {
  assert.equal(isCompareShaped('Both my parents had Acko earlier, are they covered now?'), false);
  assert.equal(isCompareShaped('my two policies, how do they stack up on co-pay'), true);
  assert.equal(compareRiderDecline('should I get the surgery now or wait'), null);
  assert.equal(compareRiderDecline('Which policy should I use for knee replacement?'), null);
  assert.equal(compareRiderDecline('Star Health and HDFC ERGO both cover hip replacement. Should I delay the surgery?'), null);
});

const HELD = new Map([['h1', { insurerName: 'HDFC ERGO General Insurance', productName: 'Zentiva Care Shield' }], ['h2', { insurerName: 'Star Health and Allied Insurance', productName: 'Morvane Health Plus' }]]);
const HELD_CARE = new Map([['h1', { insurerName: 'Care Health Insurance Limited', productName: 'Care Supreme' }], ['h2', { insurerName: 'HDFC ERGO', productName: 'Zentiva Care Shield' }]]);

test('two different held policies named in one message are a compare for the service check (namesTwoHeldPolicies)', () => {
  assert.equal(namesTwoHeldPolicies('Star Health and HDFC ERGO both cover hip replacement. Should I delay the surgery?', HELD), true);
  assert.equal(namesTwoHeldPolicies('Zentiva Care Shield and Morvane Health Plus both cover hip replacement.', HELD), true);
  assert.equal(compareAskDecline('Zentiva Care Shield and Morvane Health Plus both cover hip replacement. Should I delay the surgery?'), 'medical_advice');
  // One held policy, one company named twice, or names that are not held: never two.
  assert.equal(namesTwoHeldPolicies('Does my Star Health policy cover hip replacement, should I delay it?', HELD), false);
  assert.equal(namesTwoHeldPolicies('My Care Supreme policy from Care Health, should I inform them before admission?', HELD_CARE), false);
  assert.equal(namesTwoHeldPolicies('Acko and Niva Bupa both cover it, should I delay?', HELD), false);
  assert.equal(namesTwoHeldPolicies('Star Health and HDFC ERGO', new Map([['h1', HELD.get('h1')]])), false);
  assert.equal(namesTwoHeldPolicies('Star Health and HDFC ERGO', null), false);
});

test('a compare over 600 characters is still read by the list check', () => {
  const q = `Compare room rent in both my policies. ${'My father was admitted last year and the bill was long. '.repeat(12)}Should he postpone the surgery?`;
  assert.ok(q.length > 600);
  assert.equal(compareRiderDecline(q), 'medical_advice');
});

// Known misses of round 3, kept visible (not pinned as answers): a treatment-against-treatment ask with no list word, and a typo of "should".
test.todo('round 3 miss: "Compare dialysis cover in both my policies, and is dialysis better than a transplant?" (no list word)');
test.todo('round 3 miss: "compare my policies for cataract, shud mom get the operation now or not" (typo "shud" is not listed)');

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

test('review round 2: "better than" alone, a policy object, and a past insurer', () => {
  assert.equal(scopeDecline('is surgery better than daycare'), null);
  assert.equal(scopeDecline('Compare both my policies: is dialysis better than transplant cover?'), null);
  assert.equal(scopeDecline('Compare co-pay in my two policies, should I keep both policies?'), 'product_advice');
  assert.equal(scopeDecline('dono policy compare karo, should I drop one lekin refund milega?'), 'product_advice');
  // "ported from Acko" names a past insurer; a second mention of it is a compare with it.
  assert.deepEqual(unheldComparedInsurers({ message: 'I ported from Acko to HDFC ERGO last year, is my waiting period shorter now?', held: V2 }), []);
  assert.equal(unheldComparedInsurers({ message: "I moved from Acko to HDFC ERGO, is my HDFC ERGO room rent better than Acko's?", held: V2 }).length, 1);
});

test('the riders give the same answer on repeated calls (no regex state carried between messages)', () => {
  const q = 'Compare dialysis cover in both my policies, and should he stop dialysis?';
  const other = 'Compare the room rent limit in my two policies.';
  for (let i = 0; i < 3; i += 1) { assert.equal(compareRiderDecline(q), 'medical_advice'); assert.equal(compareRiderDecline(other), null); }
});
