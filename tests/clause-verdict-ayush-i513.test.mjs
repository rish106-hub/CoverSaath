// #513 q08: the standard AYUSH clause (whole sum insured as the cap) reads as a covered Yes; any extra limit, place, system gap or add-on flag stays undecided.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const STD = 'The Company shall indemnify medical expenses incurred for inpatient care treatment Under Ayurveda, Yoga and Naturopathy, Unani, Siddha and Homeopathy system of medicines during each Policy Year up to the limit of sum insured as specified in the policy schedule in any AYUSH Hospital.';
const Q = 'Is Ayurvedic or Homeopathic treatment in hospital covered?';
const run = (question, ev) => clauseVerdict({ question, evidence: [{ page: 8, tier: 'ida_wording', ...ev }], context: [] });

test('K1 standard AYUSH clause gives covered, up to the sum insured, in-patient scope kept', () => {
  const h = run(Q, { text: STD });
  assert.equal(h?.verdict, 'covered');
  assert.match(h.reason, /up to the sum insured/);
  assert.match(h.reason, /in-patient care/);
  assert.match(h.reason, /in an AYUSH hospital/);
});

const stays = [
  ['D1 add-on flag', Q, { text: STD, addOn: true }],
  ['D2 conditional flag', Q, { text: STD, conditional: true }],
  ['D5 two caps on one line', Q, { text: STD.replace('in any AYUSH Hospital.', 'in any AYUSH Hospital up to Rs. 20,000.') }],
  ['N1 sub-limit sentence on the same line', Q, { text: `${STD} A sub-limit of 10% of the sum insured applies to this benefit.` }],
  ['N3 only Ayurveda printed, ask also names Homeopathy', Q, { text: STD.replace('Under Ayurveda, Yoga and Naturopathy, Unani, Siddha and Homeopathy', 'Under Ayurveda') }],
  ['N4 government hospital only', Q, { text: STD.replace('in any AYUSH Hospital.', 'in any Government AYUSH Hospital.') }],
  ['N10 fully covered ask', 'Is Ayurvedic treatment in hospital fully covered?', { text: STD }],
  ['N20 frame phrases with no sum-insured cap', Q, { text: 'Ayurveda, Yoga and Naturopathy, Unani, Siddha and Homeopathy treatment is covered during each Policy Year in any AYUSH Hospital.' }],
];
for (const [name, q, ev] of stays) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(run(q, ev), null));
}
