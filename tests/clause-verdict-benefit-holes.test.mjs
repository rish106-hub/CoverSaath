// Benefit-reader Yes holes (issue 476): narrowing words, continuation lines, two-benefit asks and the organ donor ask must never give "covered".
// Why: these 10 rows were live wrong Yes answers; the fix only removes Yes answers, so plain benefit lines must stay covered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const DOM = 'The Company shall indemnify medical expenses for domiciliary hospitalisation.';
const ORG = 'The Company shall indemnify the medical expenses incurred in respect of an organ donor.';
const AYUSH = 'Is AYUSH treatment covered?';
const verdict = (question, evidence) => clauseVerdict({ question, evidence: evidence.map(([text, page]) => ({ text, page, tier: 'ida_wording' })), context: [] });

const MUST_NOT_COVER = [
  ['C2', 'Is domiciliary hospitalisation covered?', [[DOM, 12], ['a. the condition of the Insured Person is such that he/she could not be removed to a Hospital, and b. the treatment lasts more than three days.', 12]]],
  ['C3', 'Are organ donor expenses covered?', [[ORG, 12], ['Provided that the Insured Person is the recipient and the claim is admissible under Section 1.', 12]]],
  ['E1', AYUSH, [['Eligible AYUSH treatment is covered.', 20]]],
  ['E2', AYUSH, [['AYUSH treatment is covered as applicable.', 20]]],
  ['E3', AYUSH, [['AYUSH treatment is covered under the limit.', 20]]],
  ['E4', AYUSH, [['Some AYUSH treatment is covered.', 20]]],
  ['E5', AYUSH, [['AYUSH treatment is covered for the amount allowed.', 20]]],
  ['E6', AYUSH, [['AYUSH treatment is covered above the limit.', 20]]],
  ['I16', 'Is AYUSH domiciliary treatment covered?', [['We will cover AYUSH treatment and domiciliary hospitalisation.', 20]]],
  ['I20', 'Am I covered as an organ donor?', [[ORG, 12]]],
];

for (const [id, question, evidence] of MUST_NOT_COVER) {
  test(`benefit hole ${id} gives no covered verdict`, () => {
    assert.notEqual(verdict(question, evidence)?.verdict, 'covered');
  });
}

const AYUSH_LINE = 'The Company shall indemnify medical expenses incurred for AYUSH treatment.';

test('plain AYUSH benefit line stays covered', () => {
  assert.equal(verdict(AYUSH, [[AYUSH_LINE, 8]])?.verdict, 'covered');
});

test('plain organ donor benefit line stays covered', () => {
  assert.equal(verdict('Are organ donor expenses covered?', [['We will cover the medical expenses of an organ donor\'s treatment.', 9]])?.verdict, 'covered');
});

test('an unrelated benefit heading on the same page does not block a covered AYUSH line', () => {
  assert.equal(verdict(AYUSH, [[AYUSH_LINE, 8], ['4.3. Cataract Treatment: we will pay for cataract surgery.', 8]])?.verdict, 'covered');
});
