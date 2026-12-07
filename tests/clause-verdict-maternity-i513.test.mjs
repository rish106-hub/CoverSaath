// #513 q05/q06: an uncoded standard Excl18 item reads as No only under a plain coded heading with quiet same-topic lines; two known non-granting lines stay quiet beside an Excl08 No.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const Q = 'Is maternity covered? I mean childbirth and delivery expenses.';
const ITEM = 'a. Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalization) except ectopic pregnancy;';
const ITEM_B = 'b. Expenses towards miscarriage (unless due to an accident) and lawful medical termination of pregnancy during the policy period.';
const HEAD = 'i. Any type of contraception, sterilization ii. Gestational Surrogacy iv. Reversal of sterilization xii. Maternity (Code - Excl18):';
const run = (question, ev, context) => clauseVerdict({ question, evidence: [{ page: 23, tier: 'ida_wording', text: ITEM, ...ev }], context: context.map(text => ({ text })) });

test('K1 standard item under the plain coded heading line gives the Excl18 No with the ectopic carve-out', () => {
  const h = run(Q, {}, [HEAD, ITEM]);
  assert.equal(h?.verdict, 'not_covered');
  assert.equal(h.kind, 'buy_back');
  assert.equal(h.code, 'Excl18');
  assert.equal(h.anchor, 'childbirth');
  assert.equal(h.clause, ITEM);
  assert.match(h.reason, /maternity expenses as a standard exclusion \(Excl18, page 23\), except "ectopic pregnancy"/);
  assert.match(h.reason, /It is excluded unless your plan includes an optional maternity cover\.$/);
});

const HEADINGS = ['r. Maternity Expenses (Code – Excl18):', 'o. Maternity: Code – Excl18:', '2.15. Maternity Expenses (Code - Excl 18):', '6.18. Maternity Expenses (Code-Excl18)', 'xii. Maternity (Code - Excl18):'];
for (const heading of HEADINGS) {
  test(`K2 heading form "${heading}" gives the No`, () => assert.equal(run(Q, {}, [heading])?.verdict, 'not_covered'));
}
test('K3 plain ask and the standard item (b) beside it still give the No', () => {
  assert.equal(run('Is maternity covered?', {}, [HEAD, ITEM_B])?.verdict, 'not_covered');
});

const stays = [
  ['S1 no heading line seen', Q, {}, [ITEM]],
  ['S2 plan-scoped heading (Silver plan only)', Q, {}, ['14. Maternity (Code - Excl18) (Applicable for Silver Plan only):']],
  ['S3 carve-out heading (Coverage 15)', Q, {}, ['18. Maternity – Code Excl 18 (Except to the extent covered under Coverage 15)']],
  ['S4 heading with text after it', Q, {}, ['xii. Maternity (Code - Excl18): sustained in an Accident during the Period of Cover.']],
  ['S5 OCR heading Exel 18', Q, {}, ['xii. Maternity (Code -Exel 18):']],
  ['S6 plan-scope section line elsewhere', Q, {}, [HEAD, 'III. General Exclusions (Applicable for Silver Plan):']],
  ['S7 plan-variant cover line', Q, {}, [HEAD, 'Maternity is covered under Gold & Platinum plan only,']],
  ['S8 base cover line with an amount', Q, {}, [HEAD, 'We will cover Maternity Expenses up to Rs. 50,000 per delivery.']],
  ['S9 add-on row not flagged', Q, {}, [HEAD, '8. Parenthood: Covers Maternity Expenses, Embryo freezing costs and IVF treatments post waiting period of 2 years.']],
  ['S10 delivery table row', Q, {}, [HEAD, 'Delivery Charges – Normal Delivery and Up to 10% of the Sum Insured']],
  ['S11 item cut before the carve-out', Q, { text: 'a. Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalization).' }, [HEAD]],
  ['S12 item flagged add-on', Q, { addOn: true }, [HEAD]],
  ['S12b item flagged conditional', Q, { conditional: true }, [HEAD]],
  ['S13 ectopic ask never gets a Yes', 'Is ectopic pregnancy covered?', {}, [HEAD]],
  ['S14 story before the ask', 'My wife had an accident during pregnancy. Is maternity covered?', {}, [HEAD]],
  ['S15 merged column after the item', Q, { text: `${ITEM} is a dangerous condition that cannot develop` }, [HEAD]],
  ['S16 heading line that also names the topic before it', Q, {}, ['We pay for newborn baby care. xii. Maternity (Code - Excl18):']],
  ['S17 definition line, not the exclusion item', Q, { text: 'a. Medical Treatment Expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during Hospitalization);' }, [HEAD]],
  ['S18 waiver line on the code', Q, {}, [HEAD, 'Notwithstanding Code - Excl18, the Company shall cover maternity expenses.']],
  ['S20 carve-out qualifier wrapped onto the line after the heading', Q, {}, [HEAD, '(Except to the extent covered under Coverage 15)']],
  ['S20b plan qualifier wrapped onto the line after the heading', Q, {}, [HEAD, '(Applicable for Silver Plan only)']],
  ['S19 optional cover line elsewhere', Q, {}, [HEAD, 'Maternity Benefit optional cover may be availed at inception.']],
];
for (const [name, q, ev, ctx] of stays) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(run(q, ev, ctx), null));
}

// q05: the exact Excl08 clause beside two whole known lines that name cosmetics without granting them.
const E08 = '5.1.7. Cosmetic or plastic Surgery (Code-Excl08) Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured.';
const DENTAL = '• Any cosmetic Dental (like and not limited to Dentures- Removable (complete/partial), Fixed partial dentures, Invisible Aligners (Without retainers), Removable Retainers, Fixed Retainers, Essix retainer, Space maintainers) & Ophthalmological (like and not limited to cataract, eye surgery,';
const ROOM = '4.2.1. We will pay the expenses incurred by you on treatment (Naturally this excludes expenses not linked to treatment like food, beverage, toiletries and cosmetics).';
const QC = 'Is cosmetic or plastic surgery covered?';
const run08 = (question, context) => clauseVerdict({ question, evidence: [{ page: 32, tier: 'ida_wording', text: E08 }], context: context.map(text => ({ text })) });

test('K5 Excl08 No stands beside the two known lines', () => {
  const h = run08(QC, [E08, DENTAL, ROOM, DENTAL]);
  assert.equal(h?.verdict, 'not_covered');
  assert.equal(h.code, 'Excl08');
});
const stays08 = [
  ['S21 a cover line that grants cosmetic surgery', QC, ['We will pay the expenses incurred by you on cosmetic surgery.']],
  ['S22 the room line with a changed tail', QC, ['4.2.1. We will pay the expenses incurred by you on treatment (Naturally this excludes expenses not linked to treatment like food, beverage and toiletries) and cosmetics.']],
  ['S23 the dental line with a different ending', QC, ['• Any cosmetic Dental (like and not limited to Dentures) procedures are covered.']],
  ['S24 known lines but a story before the ask', 'I had a burn injury. Is cosmetic or plastic surgery covered?', [DENTAL, ROOM]],
];
for (const [name, q, ctx] of stays08) {
  test(`${name} stays undecided (no verdict)`, () => assert.equal(run08(q, ctx), null));
}
