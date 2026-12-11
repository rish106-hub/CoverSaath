// Policy period and premium certificate phrases read over the whole chunk text (label and dates with no separator, label and dates on
// two lines, one table cell, a long joined line, markdown bold, a wrapped sentence). Synthetic values only. Every extracted fact must
// verify against its own chunk, and the must-stay-out rows keep their old answer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { extractFacts } from '../src/features/policy-facts/deterministic-extractors.js';
import { verifyEvidence } from '../src/features/policy-facts/evidence-verify.js';
import { sectionDocument } from '../src/features/policy-structuring/sectioner.js';

const PERIOD = 'From 01-04-2026 10:00 AM to 31-03-2027 Midnight';
const WANT_PERIOD = { startIso: '2026-04-01', endIso: '2027-03-31', days: 365 };
const WANT_PREMIUM = { amountMinor: 1_700_000, currency: 'INR' };
const html = rows => `<table>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table>`;

// Sections one block on page 3 the way prod sections stored Sarvam blocks, extracts, and verifies every extracted fact's evidence.
function read(text, tag = 'paragraph') {
  const { chunks } = sectionDocument([{ page: 3, blocks: [{ text, tag }] }]);
  const { facts } = extractFacts(chunks);
  for (const fact of facts.filter(item => item.state === 'extracted_unverified')) {
    for (const evidence of fact.evidence) {
      const chunk = chunks.find(item => item.id === evidence.clauseId);
      const result = verifyEvidence({ factType: fact.factType, value: fact.value, quote: evidence.quote, page: evidence.page, blockIndex: evidence.blockIndex }, chunk);
      assert.ok(result.ok, `${fact.factType} evidence must verify: ${result.reason}`);
    }
  }
  return Object.fromEntries(facts.map(fact => [fact.factType, fact]));
}

const periodRows = [
  ['P1 label and dates on one line, no separator', `Period of Insurance ${PERIOD}`],
  ['P2 label on one line, dates on the next', `Period of Insurance\n${PERIOD}`],
  ['P3 label and dates in one table cell', html([[`Period of Insurance ${PERIOD}`, 'Transaction No.', 'T0001']]), 'table'],
  ['P4 a joined paragraph line over 500 characters', `Details of Policyholder Policyholder Name ASHA TESTER ${'Correspondence Address 1 Test Road Testville '.repeat(10)}Period of Insurance ${PERIOD} Premium Frequency Full Pay`],
  ['P5 a markdown table line in a table block', `| Period of Insurance | ${PERIOD} |\n|---|---|`, 'table'],
  ['P6 times in Hrs and a capital To', 'Period of Insurance From 01-04-2026 00:00 Hrs To 31-03-2027 23:59 Hrs'],
  ['P7 dates with month names', 'Period of Insurance 01 Apr 2026 to 31 Mar 2027'],
];

for (const [name, text, tag] of periodRows) {
  test(`policy period: ${name}`, () => {
    const found = read(text, tag);
    assert.equal(found.policy_period?.state, 'extracted_unverified');
    assert.deepEqual(found.policy_period.value, WANT_PERIOD);
  });
}

test('policy period: P4 also holds a line longer than maxLineChars', () => {
  assert.ok(periodRows[3][1].length > 500);
});

test('policy period: P8 a "Label: value" line keeps its one evidence entry', () => {
  const found = read('Policy Period: 01/04/2026 - 31/03/2027');
  assert.deepEqual(found.policy_period.value, WANT_PERIOD);
  assert.equal(found.policy_period.evidence.length, 1);
  assert.equal(found.policy_period.evidence[0].quote, 'Policy Period: 01/04/2026 - 31/03/2027');
});

test('policy period: P9 a "Label | value" row keeps its tight quote as the only evidence', () => {
  const found = read(html([['Correspondence Address', '1 Test Road', 'Period of Insurance', PERIOD]]), 'table');
  assert.deepEqual(found.policy_period.value, WANT_PERIOD);
  assert.equal(found.policy_period.evidence.length, 1);
  assert.equal(found.policy_period.evidence[0].quote, `Period of Insurance | ${PERIOD}`);
});

const periodOut = [
  ['N1 wording sentence with no dates', 'Period of Insurance as stated in the Policy Schedule from first April to thirty-first March each year.'],
  ['N2 wording example with "is from"', 'For example, if the Period of Insurance is from 01-04-2026 to 31-03-2027, the cover ends on 31-03-2027.'],
  ['N3 receipt "for the period" with no label', 'issued to the proposer for the period\n01-04-2026 to 31-03-2027 .'],
  ['N4 a policy term in years', html([['Policy Period', '1 Year']]), 'table'],
  ['N5 previous policy period', 'Previous Policy Period From 01-04-2025 to 31-03-2026'],
  ['N6 expiring policy period with a colon', 'Expiring Policy Period: 01-04-2025 to 31-03-2026'],
  ['N8 a label ending one table row never pairs with dates opening the next row', html([['Policy Number', 'Period of Insurance'], ['01-04-2026 to 31-03-2027', 'Full Pay']]), 'table'],
];

for (const [name, text, tag] of periodOut) {
  test(`policy period stays unread: ${name}`, () => {
    assert.equal(read(text, tag).policy_period, undefined);
  });
}

test('policy period: N7 the current period is read and the previous one beside it is not', () => {
  const found = read(`Period of Insurance ${PERIOD}\nPrevious Policy Period From 01-04-2025 to 31-03-2026`);
  assert.equal(found.policy_period.state, 'extracted_unverified');
  assert.deepEqual(found.policy_period.value, WANT_PERIOD);
});

const premiumRows = [
  ['M1 plain sentence', 'This is to certify that we have received an amount of ₹ 17,000 towards premium from the proposer.'],
  ['M2 amount in markdown bold', 'This is to certify that we have received an amount of **₹ 17,000** towards premium from the proposer.'],
  ['M3 wrapped before "towards"', 'This is to certify that we have received an amount of ₹ 17,000\ntowards premium from the proposer.'],
  ['M4 wrapped before the amount', 'This is to certify that we have received an amount of\n₹ 17,000 towards premium from the proposer.'],
  ['M5 "/-" suffix with no space', 'This is to certify that we have received an amount of ₹17,000/- towards premium from the proposer.'],
  ['M6 Rs.', 'This is to certify that we have received an amount of Rs. 17,000 towards premium from the proposer.'],
];

for (const [name, text] of premiumRows) {
  test(`premium total: ${name}`, () => {
    const found = read(text);
    assert.equal(found.premium_total?.state, 'extracted_unverified');
    assert.deepEqual(found.premium_total.value, WANT_PREMIUM);
  });
}

test('premium total: M1 keeps the same quote as the per-line reading did', () => {
  assert.equal(read(premiumRows[0][1]).premium_total.evidence[0].quote, 'received an amount of ₹ 17,000 towards premium');
});

const premiumOut = [
  ['M7 an amount towards something else', 'we have received an amount of ₹ 500 towards stamp duty.'],
  ['M8 a LaTeX rupee (documented residual)', 'This is to certify that we have received an amount of $₹$ 17,000 towards premium from the proposer.'],
];

for (const [name, text] of premiumOut) {
  test(`premium total stays unread: ${name}`, () => {
    assert.equal(read(text).premium_total, undefined);
  });
}

test('premium: M9 per-member premium rows give no base and no total', () => {
  const found = read(html([['Particulars', 'A TESTER', 'B TESTER', 'C TESTER'], ['Base Premium (A)', '10,000', '5,000', '2,000'], ['Total Premium after discount (E-F)', '9,000', '4,000', '1,500']]), 'table');
  assert.equal(found.premium_base, undefined);
  assert.equal(found.premium_total, undefined);
});
