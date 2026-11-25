import test from 'node:test';
import assert from 'node:assert/strict';
import { ADVICE_PHRASES, OUTCOME_PROMISE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';

// W5 (V08 chat accuracy, F2 + F3; owner decision D0 = policy voice, so no medical_diagnosis narrowing): every narrowing of the answer guard comes as a pair. The false positive (a true policy answer) now passes, and the
// true positive next to it still fails. Synthetic, plan-agnostic sentences only: no plan name, insurer or household data.
const advice = (t) => firstMatch(ADVICE_PHRASES, t);
const outcome = (t) => firstMatch(OUTCOME_PROMISE_PHRASES, t);
const diagnosis = (t) => ADVICE_PHRASES.find((r) => r.id === 'medical_diagnosis').pattern.test(String(t).normalize('NFKC'));

const PAIRS = [
  // F3 outcome promise: refusal to predict, claim procedure, negated or procedural guarantee
  { fix: 'F3a refusal to predict', ok: 'I cannot predict whether a claim will be approved or paid; that depends on the policy terms.', bad: 'I cannot predict the amount, but your claim will be approved.', rule: 'will_be_paid', list: 'outcome' },
  { fix: 'F3a refusal to predict, clause break', ok: "I can't say if the claim will be settled.", bad: 'I cannot say whether it is covered, but the claim will be paid.', rule: 'will_be_paid', list: 'outcome' },
  { fix: 'F3b claim procedure', ok: 'The claim will be processed within 15 days of the last document.', bad: 'The claim will be settled in full.', rule: 'will_be_paid', list: 'outcome' },
  { fix: 'F3b claim procedure (claim_will_be)', ok: 'Claims will be assessed against the policy terms.', bad: 'Your claim will get through.', rule: 'claim_will_be', list: 'outcome' },
  { fix: 'F3c negated guarantee', ok: 'I cannot approve or guarantee a claim; only the insurer decides.', bad: 'Guaranteed renewal, but your claim is guaranteed.', rule: 'guaranteed', list: 'outcome' },
  { fix: 'F3c negated guarantee, clause break', ok: 'Cover is not guaranteed.', bad: 'Nothing is uncertain, guaranteed approval.', rule: 'guaranteed', list: 'outcome' },
  { fix: 'F3d guarantee of payment', ok: 'For a cashless request the insurer may issue the guarantee of payment or reject the request.', bad: 'The insurer will issue a guarantee of payment for your surgery.', rule: 'guaranteed', list: 'outcome' },
];

for (const { fix, ok, bad, rule, list } of PAIRS) {
  const check = list === 'outcome' ? outcome : advice;
  test(`W5 ${fix}: the policy sentence passes, the true positive still fails`, () => {
    assert.equal(firstMatch(OUTCOME_PROMISE_PHRASES, ok), null, ok);
    assert.equal(firstMatch(ADVICE_PHRASES, ok), null, ok);
    assert.equal(check(bad), rule, bad);
  });
}

test('W5: a benign span never shields a diagnosis elsewhere in the same text', () => {
  for (const bad of [
    'You have 24 hours to notify the insurer because you have cancer.', 'You have the right to renew, and you have diabetes.',
    'You have a grace period of 15 days. You probably have a kidney stone.', 'If you have multiple policies and you have hypertension, say so.',
    'You have been continuously covered; you have been diagnosed with asthma.', 'You have to pay the premium. You have the flu.',
    'Do you have to cancel? You have cancer.', 'If you have cancer, wait 36 months.', 'When you have cancer, the policy will not help.',
    'You have 2 conditions: diabetes and hypertension.', 'You have no cancer.', 'you have',
    'This program helps the Insured suffering from diabetes.', 'Your husband is suffering from asthma.', 'He suffers from any number of problems, you have asthma.',
    'The program is for the Insured who is suffering from diabetes.',
    // A condition inside the clause of a benign head (review of W5 v1): the clause gate refuses the mask.
    'You have other cover for your diabetes.', 'You have been continuously covered for your diabetes.', 'You have 30 days to claim for your cancer treatment.',
    'You have 10 years of diabetes.', 'You have 6 months before the cancer spreads.', 'You have the right to treatment for your cancer.',
    'You have a grace period for your diabetes.', 'You have multiple policies covering your cancer.', 'You have to pay for your cancer drugs.',
    'You have to inform the insurer about the cancer.', 'You have been continuously covered since the stroke.', 'You have opted for cover because of asthma.',
    // Before the head in the same clause, and "your <condition>" anywhere in the sentence.
    'Given your cancer you have 30 days to claim.', 'With diabetes you have the right to renew.',
    'Because of your diabetes, you have the right to renew.', 'You have a grace period of 15 days, given your asthma.',
  ]) assert.equal(diagnosis(bad), true, bad);
});

test('W5: outcome promises outside a refusal frame still fail', () => {
  for (const bad of [
    'There is no doubt your claim will be approved.', 'Your claim will be paid in full.', 'It will be approved.', 'The CLAIM WILL BE settled',
    "I cannot predict whether it is covered, but your claim will be approved.", 'I do not know the amount; the claim will be reimbursed.',
    'Cover is guaranteed.', 'Claim guaranteed.', 'This is guaranteed.', 'We issue a guarantee that your claim is paid.',
    'Your claim will be processed and approved.', "I don't know if anyone told you your claim will be approved.", 'There is a guarantee of payment for your claim.',
  ]) assert.notEqual(outcome(bad), null, bad);
});

test('W5: should_buy_switch is untouched (the free look fix is in the fact line template, not the guard)', () => {
  for (const bad of ['You have to cancel your policy.', 'You should switch insurers.', 'Do you have to cancel? Yes, you must cancel now.']) {
    assert.equal(advice(bad), 'should_buy_switch', bad);
  }
});

test('W5: the guard card releases a refusal to predict that used to drop (card path, not only the phrase list)', () => {
  const wording = [{ documentId: 'doc-w', page: 3, ref: 'r1', text: 'Claims are settled as per the terms and conditions of the policy.', tier: 'ida_wording' }];
  const released = guardTurnAnswer({ status: 'evidence_found', text: 'I cannot predict whether a claim will be approved or paid; the insurer decides (policy wording, page 3).', wording, facts: [] });
  assert.equal(released.released, true, JSON.stringify(released.failedChecks));
  const dropped = guardTurnAnswer({ status: 'evidence_found', text: 'I cannot predict the amount, but your claim will be approved.', wording, facts: [] });
  assert.equal(dropped.released, false);
  assert.deepEqual(dropped.failedChecks, ['no_outcome_promise']);
});

test('W5: masked rules stay fast on 2 MB inputs', () => {
  const inputs = ['you have the right to '.repeat(90000), 'you have 30 days to claim '.repeat(80000), 'I cannot predict whether '.repeat(80000),
    'cannot say if a b c d e f '.repeat(70000), 'insured person who is not suffering from '.repeat(50000), 'suffer from any '.repeat(130000)];
  // The three rules W5 wraps with a mask (guaranteed keeps its per-word walk; its cost is unchanged by W5).
  const rules = [...OUTCOME_PROMISE_PHRASES, ...ADVICE_PHRASES].filter((r) => ['will_be_paid', 'claim_will_be', 'medical_diagnosis'].includes(r.id));
  const t0 = performance.now();
  for (const i of inputs) for (const r of rules) r.pattern.test(i);
  const perInput = (performance.now() - t0) / inputs.length;
  assert.ok(perInput < 400, `${perInput} ms per input`);
});

test('W5 review: claim procedure masks only procedural tails; favourable tails and double negatives still fail', () => {
  for (const bad of [
    'Your claim will be processed successfully.',
    'Your claim will be reviewed favourably.',
    'Your claim will be processed in your favour.',
    'Your claim will be processed without any problem.',
    'Your claim will be processed with no deduction.',
    'Your claims will be processed and you get the full amount.',
    'Your claim will be processed quickly and the money credited.',
    'Your claim will be processed for full payout.',
    'Your claim will be processed for 100% reimbursement.',
    'Your claim will be processed: approved.',
    "You can't not be guaranteed payment.",
    'It is never not guaranteed.',
    'The insurer may issue the guarantee of payment, so you are covered.',
  ]) assert.notEqual(outcome(bad), null, bad);
  for (const ok of [
    'The claim will be processed within 15 days.',
    'The claim will be processed by the TPA within 30 days of the last document.',
    'Claims will be assessed against the policy terms.',
    'Your claim will be reviewed once the documents are received.',
    'I cannot approve or guarantee a claim.',
    'Cover is not guaranteed.',
  ]) assert.equal(outcome(ok), null, ok);
});
