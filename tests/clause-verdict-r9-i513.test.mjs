// #513 R9: whole AYUSH cover rows that print no cover verb (benefit-table rows) or name AYUSH in a whole-policy cover line read as an umbrella Yes.
// Closed whole-line forms only: any limit, condition, second treatment, flag or narrowing line keeps today's reading (no verdict). Synthetic text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const Q = 'Is Ayurvedic or Homeopathic treatment in hospital covered?';
const run = (question, ev, context = []) => clauseVerdict({ question, evidence: [{ page: 4, tier: 'ida_wording', ...ev }], context: context.map(text => ({ text })) });

const fires = [
  ['F1 table row "Covered up to full Sum Insured"', 'AYUSH Cover Covered up to full Sum Insured', /covers AYUSH treatment, up to the sum insured \(page 4\)/],
  ['F2 table row "Actuals up to Sum Insured"', 'AYUSH Treatment Actuals up to Sum Insured', /covers AYUSH treatment, up to the sum insured/],
  ['F3 "upto the full Sum Insured" with an end stop', 'AYUSH Benefit Covered upto the full Sum Insured.', /up to the sum insured/],
  ['F4 list marker before the row', 'a) AYUSH Treatment Actuals up to Sum Insured', /up to the sum insured/],
  ['F5 whole-policy cover line', 'This Policy covers Allopathic and AYUSH treatments taken in India ONLY.', /covers AYUSH treatment, for treatment taken in India/],
];
for (const [name, text, reason] of fires) {
  test(`${name} reads as covered`, () => {
    const hit = run(Q, { text });
    assert.equal(hit?.verdict, 'covered');
    assert.equal(hit.kind, 'benefit');
    assert.equal(hit.page, 4);
    assert.match(hit.reason, reason);
  });
}

test('F6 a plain AYUSH ask (no system named) also reads the table row as covered', () => {
  assert.equal(run('Is AYUSH treatment covered?', { text: 'AYUSH Cover Covered up to full Sum Insured' })?.verdict, 'covered');
});

const stays = [
  ['S1 percent cap in the row', Q, { text: 'AYUSH Cover Covered up to 25% of Sum Insured' }],
  ['S2 amount cap in the row', Q, { text: 'AYUSH Treatment Actuals up to Rs. 20,000' }],
  ['S3 not covered in the same row', Q, { text: 'AYUSH Treatment Not Covered' }],
  ['S4 waiting period after the row', Q, { text: 'AYUSH Cover Covered up to full Sum Insured subject to 2 years waiting period' }],
  ['S5 sub-limit in the schedule', Q, { text: 'AYUSH Treatment Covered up to the Sub-limit specified in the Policy Schedule' }],
  ['S6 if opted', Q, { text: 'AYUSH Cover Covered up to full Sum Insured if opted' }],
  ['S7 a second treatment in the same row', Q, { text: 'AYUSH Cover Covered up to full Sum Insured Health Checkup Covered up to Rs 5000' }],
  ['S8 add-on flag on the row', Q, { text: 'AYUSH Cover Covered up to full Sum Insured', addOn: true }],
  ['S9 conditional flag on the row', Q, { text: 'AYUSH Treatment Actuals up to Sum Insured', conditional: true }],
  ['S10 policy line without AYUSH', Q, { text: 'This Policy covers Allopathic treatments taken in India ONLY.' }],
  ['S11 policy line that carves AYUSH out', Q, { text: 'This Policy covers Allopathic and AYUSH treatments taken in India ONLY, except Unani.' }],
  ['S12 a fully covered ask', 'Is Ayurvedic treatment in hospital fully covered?', { text: 'AYUSH Cover Covered up to full Sum Insured' }],
];
for (const [name, question, ev] of stays) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(run(question, ev), null));
}

test('S13 another line seen that narrows AYUSH vetoes the row (umbrella veto still runs)', () => {
  assert.equal(run(Q, { text: 'AYUSH Treatment Actuals up to Sum Insured' }, ['AYUSH Treatment is payable only in a Government Hospital.']), null);
  assert.equal(run(Q, { text: 'This Policy covers Allopathic and AYUSH treatments taken in India ONLY.' }, ['Any form of AYUSH Treatments, except as mentioned in Appendix A']), null);
});

test('S14 an ask on another topic never reads the AYUSH row', () => {
  assert.equal(run('Is cosmetic surgery covered?', { text: 'AYUSH Cover Covered up to full Sum Insured' }), null);
});
