// Unit rows for the schedule-row reader (chat failure C05). Synthetic schedule rows only.
// Why: a No may come only from an anchored "label: value" whole cell of the person's own page; every near miss must stay null.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scheduleNotCoveredRow } from '../src/features/insurance-rules/schedule-row-verdict.js';

const read = (text, page = 3, topic = 'bonus') => scheduleNotCoveredRow({ topic, clauses: [{ text, page }] });

test('"Cumulative Bonus: Not Covered" gives a not_covered hit with the row, page and printed label as anchor', () => {
  const hit = read('Cumulative Bonus: Not Covered');
  assert.equal(hit.verdict, 'not_covered');
  assert.equal(hit.tier, 'own_pdf');
  assert.equal(hit.page, 3);
  assert.equal(hit.anchor, 'Cumulative Bonus');
  assert.equal(hit.clause, 'Cumulative Bonus: Not Covered');
  assert.equal(hit.reason, 'Your policy schedule shows Cumulative Bonus: Not Covered');
  assert.ok(!/^no\./i.test(hit.reason));
  assert.ok(hit.anchor.length >= 4);
});

test('the bonus cell fires inside a multi-cell row and the row text is the whole row', () => {
  const hit = read('Cumulative Bonus: Not Covered | Plus: Covered');
  assert.equal(hit.anchor, 'Cumulative Bonus');
  assert.equal(hit.clause, 'Cumulative Bonus: Not Covered | Plus: Covered');
});

test('"Plus: Not Covered" alone never fires for a bonus question', () => {
  assert.equal(read('Plus: Not Covered'), null);
  assert.equal(read('Plus: Covered | Cumulative Bonus: 10% per year'), null);
});

test('a printed percentage keeps today path', () => {
  assert.equal(read('Cumulative Bonus: 10% per year, max 100%'), null);
});

test('"label - value" and "label: value" separators hit for the closed value set', () => {
  assert.equal(read('No Claim Bonus - Not Applicable').anchor, 'No Claim Bonus');
  assert.equal(read('No-Claim Bonus: Not Applicable').verdict, 'not_covered');
  assert.equal(read('Cumulative Bonus: Not opted').verdict, 'not_covered');
  assert.equal(read('Cumulative Bonus - Not Covered').verdict, 'not_covered');
});

// Review R1: Nil / NA can mean "no bonus earned yet", so they are not "not part of the policy".
test('review R1: "Nil", "NA" and "N.A." values give no hit', () => {
  assert.equal(read('Cumulative Bonus: Nil'), null);
  assert.equal(read('Cumulative Bonus: NA'), null);
  assert.equal(read('Cumulative Bonus: N.A.'), null);
  assert.equal(read('No Claim Bonus - Nil'), null);
});

// Review R2 (a): the separator is ":" or " - " only, never "|".
test('review R2a: a bar between label and value is not a label:value pair', () => {
  assert.equal(read('Cumulative Bonus | Not Applicable | 50%'), null);
  assert.equal(read('Opted covers | Cumulative Bonus | Not Opted'), null);
  assert.equal(read('No-Claim Bonus | Not Applicable'), null);
});

// Review R2 (b): after the value only the line end or a next "Label: value" cell may follow.
test('review R2b: a bare trailing cell gives no hit, a next label:value cell keeps the hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered | 50%'), null);
  assert.equal(read('Cumulative Bonus: Not Covered | Plus: Covered').verdict, 'not_covered');
});

// Review R2 (d): any label that starts with the bonus label is a possible second reading.
test('review R2d: "Cumulative Bonus Super: Opted" beside a Not Covered row gives no hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered\nCumulative Bonus Super: Opted'), null);
  assert.equal(read('Cumulative Bonus Super: Opted | Cumulative Bonus: Not Covered'), null);
});

test('a value that is not the whole cell gives no hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered under section 3'), null);
  assert.equal(read('Cumulative Bonus: Not Covered, 10% after year 2'), null);
});

test('a label that is not the whole cell start gives no hit (protection, other topic, prefix)', () => {
  assert.equal(read('No claim bonus protection: Not Covered'), null);
  assert.equal(read('Bonus after a claim: Not Covered'), null);
  assert.equal(read('Claim of Cumulative Bonus: Not Covered'), null);
});

test('the same label printed with another value elsewhere is a conflict: no hit', () => {
  const clauses = [{ text: 'Cumulative Bonus: Not Covered', page: 2 }, { text: 'Cumulative Bonus: 50%', page: 5 }];
  assert.equal(scheduleNotCoveredRow({ topic: 'bonus', clauses }), null);
});

test('no integer page of 1 or more gives no hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered', null), null);
  assert.equal(read('Cumulative Bonus: Not Covered', 0), null);
  assert.equal(read('Cumulative Bonus: Not Covered', '3'), null);
});

test('a 3-letter printed label cannot anchor the card: no hit', () => {
  assert.equal(read('NCB: Not Covered'), null);
});

test('another topic or bad input gives no hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered', 3, 'maternity'), null);
  assert.equal(scheduleNotCoveredRow({ topic: 'bonus', clauses: null }), null);
  assert.equal(scheduleNotCoveredRow(), null);
});

test('conflict inside one page: a Not Covered row and a percentage row of the same label give no hit', () => {
  assert.equal(read('Cumulative Bonus: Not Covered\nNo Claim Bonus: 10% per year'), null);
  assert.equal(read('Cumulative Bonus: Not Covered | Cumulative Bonus: 25%'), null);
});

// Round 3 (C05): numbered schedule table rows and wording benefit-table rows.
const SERIAL = '9 | Cumulative Bonus | Not Covered';
const DESCRIPTION = '3 | Cumulative Bonus Benefit per year: 10% / 25% of the base Sum Insured for each claim free policy year | Section 4';
const readPages = (...clauses) => scheduleNotCoveredRow({ topic: 'bonus', clauses });

test('S1: a numbered "<n> | Cumulative Bonus | Not Covered" row gives a hit', () => {
  const hit = read(SERIAL, 6);
  assert.equal(hit.page, 6);
  assert.equal(hit.anchor, 'Cumulative Bonus');
  assert.equal(hit.reason, 'Your policy schedule shows Cumulative Bonus: Not Covered');
});

test('S2: a numbered "No Claim Bonus | Not Applicable" row gives a hit', () => {
  assert.ok(read('12 | No Claim Bonus | Not Applicable', 6));
});

test('S3: a lettered heading row stays null', () => {
  assert.equal(read('A | Cumulative Bonus | Not Opted', 6), null);
});

test('S4: a numbered row with another value is null', () => {
  assert.equal(read('9 | Cumulative Bonus | 10%', 6), null);
});

test('S5: a numbered row with a fourth cell is null', () => {
  assert.equal(read('9 | Cumulative Bonus | Not Covered | 10%', 6), null);
});

test('S6: a numbered Not Covered row plus another clause printing a value is null', () => {
  assert.equal(readPages({ text: SERIAL, page: 6 }, { text: 'Cumulative Bonus: 10%', page: 7 }), null);
});

test('S7: a wording description row listed first is skipped and the numbered row wins', () => {
  const hit = readPages({ text: DESCRIPTION, page: 11 }, { text: SERIAL, page: 6 });
  assert.equal(hit.page, 6);
});

test('S8: the description row without the section cell stays a second reading', () => {
  assert.equal(readPages({ text: DESCRIPTION.replace(' | Section 4', ''), page: 11 }, { text: SERIAL, page: 6 }), null);
});

test('S9: a description row with a short value stays a second reading', () => {
  assert.equal(readPages({ text: '3 | Cumulative Bonus Super: 10% | Section 4', page: 11 }, { text: SERIAL, page: 6 }), null);
});

test('S10: a value row with no extra words stays a second reading even with a section cell', () => {
  assert.equal(readPages({ text: '3 | Cumulative Bonus: 10% / 25% of the base Sum Insured for each claim free year | Section 4', page: 11 }, { text: SERIAL, page: 6 }), null);
});

test('S11: a numbered row with no page, or a 3-letter label, gives no hit', () => {
  assert.equal(scheduleNotCoveredRow({ topic: 'bonus', clauses: [{ text: SERIAL, page: null }] }), null);
  assert.equal(read('9 | NCB | Not Covered', 6), null);
});
