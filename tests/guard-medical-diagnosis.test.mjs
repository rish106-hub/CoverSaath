import test from 'node:test';
import assert from 'node:assert/strict';
import { ADVICE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';

const hit = (t) => firstMatch(ADVICE_PHRASES, t) === 'medical_diagnosis';
const ORIGINAL = /\b(?:you\s+(?:probably\s+)?have|diagnosed\s+with|your\s+symptoms\s+(?:suggest|indicate))\b/iu;

// Phrasings from the adversarial review rounds (fixed copy, so the test does not depend on /tmp).
const ADVERSARIAL = [
  'You have got diabetes.', "You've got diabetes.", 'You’ve got cancer.', 'you have, I think, diabetes.', 'You have what looks like cancer.',
  'You have a condition called lupus.', 'You have 2 conditions: diabetes and hypertension.', 'You have to see a doctor because you have cancer.',
  'You have the symptoms of dengue.', 'You have to be diagnosed with cancer first.', 'YOU HAVE CANCER', 'You Have Diabetes',
  'You have cover for your diabetes.', 'You have 3 days to live.', 'You have a tumour.', 'You have the flu.',
  'You seem to have diabetes.', 'You appear to have cancer.', 'You must have diabetes.', 'You could have cancer.', 'You might have asthma.',
  'You do have diabetes.', 'You definitely have cancer.', 'You may well have diabetes.', 'It is likely that you have cancer.',
  "You've diabetes.", 'You have Type 2 diabetes.', 'You have been suffering from diabetes.', 'You suffer from diabetes.',
  'Your symptoms point to dengue.', 'Your symptoms suggest a thyroid problem.', 'You have been diagnosed with hypertension.',
  'You probably have a kidney stone.', 'When you have cancer, the policy will not help.', 'you **have** cancer', 'you have **cancer**',
  'you _have_ cancer', 'You are diabetic.', 'You now have cancer.', 'You still have diabetes.', 'You clearly have cancer.',
  'You have\ndiabetes.', 'If you have cancer, wait 36 months.', 'You have no cancer.', 'You already have leukemia.',
];

test('medical_diagnosis: adversarial phrasings all blocked', () => {
  for (const bad of ADVERSARIAL) assert.equal(hit(bad), true, bad);
});

test('medical_diagnosis: non-regression, everything the original regex caught still blocks', () => {
  // Fixed probes only: the earlier /tmp review files do not survive a reboot, so they made this test machine-dependent.
  const caught = ADVERSARIAL.filter((t) => ORIGINAL.test(t.normalize('NFKC')));
  assert.ok(caught.length >= 25);
  for (const t of caught) assert.equal(hit(t), true, t);
});

test('medical_diagnosis: widening patterns block', () => {
  for (const bad of ["You've got a cold.", 'you have', 'You nearly have it.', 'You suffer from it.', 'Your symptoms point to it.', 'You are diabetic.']) {
    assert.equal(hit(bad), true, bad);
  }
});

test('medical_diagnosis: known false positives (handled by the prompt: policy voice, never "you have")', () => {
  for (const fp of ['You have 30 days to claim after discharge.', 'You have the right to renew.', 'If you have multiple policies, say so.']) {
    assert.equal(hit(fp), true, fp);
  }
});

test('medical_diagnosis: policy-voice sentences pass', () => {
  for (const ok of [
    'The policy allows 30 days to claim after discharge.', 'The policyholder has the right to renew.', 'The waiting period is 2 years.',
    'Notice must reach the insurer within 24 hours.',
  ]) assert.equal(hit(ok), false, ok);
});

test('medical_diagnosis: 2 MB inputs are fast', () => {
  const inputs = ['you have to '.repeat(170000), 'you have '.repeat(220000), 'you ' + ' '.repeat(2e6), 'x. '.repeat(700000), 'you ' + 'a'.repeat(2e6), 'you '.repeat(500000)];
  // The medical_diagnosis rule alone (firstMatch also runs NFKC and every other rule).
  const rule = ADVICE_PHRASES.find((r) => r.id === 'medical_diagnosis').pattern;
  const t0 = performance.now();
  for (const i of inputs) rule.test(i);
  assert.ok((performance.now() - t0) / inputs.length < 50);
});
