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

// #513 q08 umbrella: a plain line that prints only the umbrella word AYUSH covers a named-system ask, unless any line seen narrows it.
const TAT = 'We will cover Medical Expenses incurred for treatment as In-Patient or Day Care Treatment in an AYUSH Hospital/ AYUSH day care centre.';
const runCtx = (question, ev, context) => clauseVerdict({ question, evidence: [{ page: 13, tier: 'ida_wording', ...ev }], context: context.map(text => ({ text })) });

test('K2 umbrella AYUSH line (TATA wording) answers a named-system ask with covered and keeps the printed place', () => {
  const h = runCtx(Q, { text: TAT }, ['B5. AYUSH Benefit', 'AYUSH Hospital means a healthcare facility wherein treatment is carried out by AYUSH Medical Practitioner(s).']);
  assert.equal(h?.verdict, 'covered');
  assert.equal(h.kind, 'benefit');
  assert.equal(h.page, 13);
  assert.match(h.reason, /AYUSH treatment, as in-patient or day care treatment in an AYUSH hospital or AYUSH day care centre \(page 13\)/);
});
test('K3 plain umbrella line, single named system ask', () => {
  assert.equal(runCtx('Is Homeopathic treatment in hospital covered?', { text: 'We will cover AYUSH in-patient treatment.' }, [])?.verdict, 'covered');
});
test('K4 plain AYUSH ask on the umbrella line keeps the base reading (no system named, no umbrella path)', () => {
  assert.equal(runCtx('Is AYUSH treatment covered?', { text: 'We will cover AYUSH in-patient treatment.' }, [])?.verdict, 'covered');
});

const umbrellaStays = [
  ['U1 (N14) next line says Ayurveda only', Q, { text: TAT }, ['This benefit is available for Ayurveda treatment only.']],
  ['U2 (N14) narrowing line is evidence on another page', 'Is Homeopathic treatment in hospital covered?', { text: TAT }, ['Homoeopathy treatment is not covered under this policy.']],
  ['U3 except Unani', Q, { text: TAT }, ['AYUSH treatment is covered except Unani and Siddha.']],
  ['U4 sub-limit for AYUSH', Q, { text: TAT }, ['A sub-limit of Rs. 20,000 applies to AYUSH treatment.']],
  ['U5 percent cap for Ayurveda', Q, { text: TAT }, ['Ayurvedic treatment is payable at 25% of the sum insured.']],
  ['U6 government hospital only', Q, { text: TAT }, ['AYUSH treatment is payable only in a Government AYUSH Hospital.']],
  ['U7 India only', Q, { text: TAT }, ['AYUSH treatment taken in India only is covered.']],
  ['U8 limited to Homeopathy', Q, { text: TAT }, ['The AYUSH benefit is limited to Homeopathy.']],
  ['U9 add-on flag on the umbrella line (N6c)', Q, { text: TAT, addOn: true }, ['5. Optional Add-on Covers']],
  ['U10 conditional flag on the umbrella line', Q, { text: TAT, conditional: true }, []],
  ['U11 plan-scoped umbrella line', Q, { text: 'We will cover AYUSH in-patient treatment (Gold plan only).' }, []],
  ['U12 OPD umbrella line', Q, { text: 'We will cover AYUSH OPD treatment.' }, []],
  ['U13 out-patient umbrella line', Q, { text: 'We will cover AYUSH out-patient treatment.' }, []],
  ['U14 optional cover umbrella line', Q, { text: 'We will cover AYUSH treatment as an optional cover.' }, []],
  ['U15 exclusion of the system on the same topic', Q, { text: TAT }, ['Code - Excl25 Ayurvedic and Homeopathic treatment in any AYUSH Hospital is excluded.']],
  ['U16 umbrella line with a government place', Q, { text: 'We will cover AYUSH in-patient treatment in a Government hospital.' }, []],
  ['U17 umbrella line with an India place', Q, { text: 'We will cover AYUSH in-patient treatment in India.' }, []],
  ['U18 same-page condition line', Q, { text: `${TAT}\nProvided that the treatment lasts more than 24 hours.` }, []],
  ['U19 line printing some systems still needs every named one', Q, { text: 'We will cover AYUSH in-patient treatment under Ayurveda.' }, []],
];
for (const [name, q, ev, ctx] of umbrellaStays) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(runCtx(q, ev, ctx), null));
}
test('U20 the umbrella path never gives a No', () => {
  assert.notEqual(runCtx(Q, { text: TAT }, ['Ayurveda treatment is not covered.'])?.verdict, 'not_covered');
});

const CARVE = 'x. Any form of Non-Allopathic treatment (except AYUSH Benefit), Hydrotherapy, Acupuncture, Reflexology, Chiropractic treatment or any other form of indigenous system of medicine.';
test('K5 the whole known carve-out line (AYUSH excepted from the non-allopathic exclusion) does not veto the umbrella Yes', () => {
  assert.equal(runCtx(Q, { text: TAT }, [CARVE])?.verdict, 'covered');
});
const carveStays = [
  ['U21 carve-out line with a cap added', [CARVE.replace('(except AYUSH Benefit)', '(except AYUSH Benefit up to Rs. 20,000)')]],
  ['U22 carve-out line naming one system', [CARVE.replace('(except AYUSH Benefit)', '(except Ayurveda)')]],
  ['U23 India-only admissibility line (TATA wording)', ['ii. Medical Expenses incurred for AYUSH treatment shall be assessed only under benefit B8 of this policy and shall be admissible only if incurred within India.']],
  ['U24 known carve-out line plus a narrowing line', [CARVE, 'This benefit is available for Ayurveda treatment only.']],
];
for (const [name, ctx] of carveStays) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(runCtx(Q, { text: TAT }, ctx), null));
}

// R25 levers (#513): Aditya Birla AYUSH row (A-min) and "100% of Sum Insured" on a plain AYUSH line (D).
const ABC_ROW = 'AYUSH Treatment Any form of AYUSH Treatments, except as mentioned under Section AYUSH Treatment in Appendix A';
const SI100 = 'Expenses incurred for inpatient care treatment under Ayurveda, Yoga and Naturopathy, Unani, Siddha and Homeopathy systems of medicines is covered up to 100% of Sum Insured, during each policy year as specified in the policy schedule.';
test('R25-A E21 row line does not veto the umbrella Yes', () => {
  assert.equal(runCtx(Q, { text: TAT }, [ABC_ROW])?.verdict, 'covered');
});
test('R25-A near variant still vetoes', () => {
  assert.equal(runCtx(Q, { text: TAT }, [`${ABC_ROW}, only in a Government hospital`]), null);
});
test('R25-D 100% of SI on a plain AYUSH line is the whole sum insured', () => {
  const h = run(Q, { text: SI100 });
  assert.equal(h?.verdict, 'covered');
  assert.match(h.reason, /up to the sum insured/);
});
test('R25-D 15% stays undecided', () => {
  assert.notEqual(run(Q, { text: SI100.replace('100%', '15%') })?.verdict, 'covered');
});
test('R25-D 100% plus a printed amount stays undecided', () => {
  assert.notEqual(run(Q, { text: SI100.replace(/\.$/, ' subject to a maximum of Rs. 50,000.') })?.verdict, 'covered');
});
// Result recorded on origin/main before the change.
const BASE_ORGAN = {"verdict":"covered","kind":"benefit","reason":"The insurer's wording covers an organ donor's treatment, up to 100% of Sum Insured (page 8).","code":null,"page":8,"tier":"ida_wording","factId":null,"clause":"Organ donor expenses are covered up to 100% of Sum Insured.","anchor":"Organ donor"};
test('R25-D non-AYUSH line unchanged', () => {
  const h = run('Are organ donor expenses covered?', { text: 'Organ donor expenses are covered up to 100% of Sum Insured.' });
  assert.deepEqual(h, BASE_ORGAN);
});
