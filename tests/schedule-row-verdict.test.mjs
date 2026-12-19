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

test('"No Claim Bonus - Nil" and table-bar separators hit', () => {
  assert.equal(read('No Claim Bonus - Nil').anchor, 'No Claim Bonus');
  assert.equal(read('No-Claim Bonus | Not Applicable').verdict, 'not_covered');
  assert.equal(read('Cumulative Bonus: N.A.').verdict, 'not_covered');
  assert.equal(read('Cumulative Bonus: Not opted').verdict, 'not_covered');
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
