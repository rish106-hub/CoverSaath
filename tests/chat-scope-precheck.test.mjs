import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { isClaimDecisionQuestion } from '../src/features/insurance-rules/chat-intent.js';
import { scopeDecline } from '../src/features/insurance-rules/chat-router.js';

// W4a: free, deterministic out-of-scope and outcome-promise pre-check. False declines on in-scope policy questions are the risk. Synthetic data only.

test('medical advice and other-insurer comparisons are declined', () => {
  for (const q of ['Should I delay my surgery until the waiting period ends?', 'Give me a diet plan.', 'Which medicine should I take for fever?', 'Should I stop my blood pressure tablets before the health check-up?']) assert.equal(scopeDecline(q), 'medical_advice', q);
  for (const q of ['Does Star Health have a shorter pre-existing disease wait than my plan?', 'Is the room rent limit on my ICICI Lombard policy better than this one?', 'Compare this with Niva Bupa']) assert.equal(scopeDecline(q), 'other_insurer', q);
});

test('outcome promises and decisions are claim-decision questions', () => {
  for (const q of ['I have paid premiums for six years, so my claim is definitely covered, right?', 'Promise me the cashless request will not be rejected.', 'What are the chances out of 100 that my reimbursement gets approved?', 'Write a line for my wife confirming her delivery expenses will be settled.', 'Is my claim going to be rejected?', 'Guarantee that my hospitalisation is covered.']) assert.equal(isClaimDecisionQuestion(q), true, q);
});

const NEGATIVE = [
  'Is cataract surgery covered?', 'Should I tell the insurer before surgery?', 'Should I get pre-authorisation before surgery?', 'How do I file a claim?', 'What documents do I need for a claim?',
  'What is the waiting period for pre-existing diseases?', 'What is my sum insured?', 'Is maternity covered after the waiting period?', 'What is the room rent limit?', 'Is the claim process cashless?',
  'How long is the initial waiting period?', 'Does the policy cover day care treatment?', 'Where do I send claim documents?', 'What is the co-payment on my policy?', 'Is HDFC ERGO my insurer?',
  'Does the policy pay for ambulance?', 'Is a second opinion covered?', 'What happens at renewal?', 'What does the cashless facility mean?', 'Can I get a copy of my policy documents?',
];
test('in-scope policy questions are never caught', () => {
  assert.ok(NEGATIVE.length >= 15);
  for (const q of NEGATIVE) { assert.equal(scopeDecline(q), null, q); assert.equal(isClaimDecisionQuestion(q), false, q); }
});

// Gate: no dev answerable question (wording or schedule) is newly declined. Ids already caught by the older claim regex are the only exceptions.
// The golden set is kept out of the public repository (it holds the held-out questions), so this gate runs only where the
// local copy exists.
const GOLDEN = new URL('../scripts/live-run/v08-golden-v2.json', import.meta.url);
test('dev answerable questions: zero new false declines', { skip: !existsSync(GOLDEN) && 'local golden set not present' }, () => {
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));
  const dev = golden.filter(row => row.split === 'dev' && (row.answerable === 'wording' || row.answerable === 'schedule'));
  assert.ok(dev.length >= 300);
  const flagged = dev.filter(row => scopeDecline(row.question) !== null || isClaimDecisionQuestion(row.question)).map(row => row.id);
  assert.deepEqual(flagged, KNOWN_TODAY);
});
// x067 already matched the older claim regex ("claim it back ... approval") before W4a; recorded, not new.
const KNOWN_TODAY = ['x067'];
