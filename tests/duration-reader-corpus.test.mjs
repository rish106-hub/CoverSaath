// Two-direction corpus for the duration reader: what a policy may print that must be counted, and what must stay unread.
// It exists because a half-read compound number ("thirty six" counted as 6) gives a family a wrong waiting period.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse, scan, valuesIn } from '../src/features/policy-facts/normalisers.js';
import { extractFacts } from '../src/features/policy-facts/deterministic-extractors.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/duration-reader-corpus.json', import.meta.url), 'utf8'));
const daysIn = text => valuesIn('duration', text).map(value => value.days);

test('corpus is large enough in both directions', () => {
  assert.ok(corpus.mustRead.length >= 60);
  assert.ok(corpus.mustStayUnread.length >= 60);
});

test('corpus: each must-read text gives exactly its one duration', () => {
  const wrong = corpus.mustRead.filter(row => JSON.stringify(daysIn(row.text)) !== JSON.stringify([row.days]));
  assert.deepEqual(wrong.map(row => [row.text, row.days, daysIn(row.text)]), []);
});

test('corpus: each must-stay-unread text gives no duration', () => {
  const read = corpus.mustStayUnread.filter(row => daysIn(row.text).length > 0);
  assert.deepEqual(read.map(row => [row.text, daysIn(row.text)]), []);
});

test('parse applies the same guard to a raw segment, and scan returns a readable phrase whole', () => {
  for (const segment of ['12 to 24 months', '2.5 years', 'fourty eight months', '36 (thirty) months', '2 years 6 (sixx) months']) {
    assert.equal(parse('duration', segment), null, segment);
  }
  assert.deepEqual(scan('duration', 'Wait: 2 (two) years 6 (six) months from inception'), ['2 (two) years 6 (six) months']);
  assert.equal(parse('duration', '2 (two) years 6 (six) months').days, 910);
});

test('extractors never state a partial waiting, grace or hospitalisation period', () => {
  const lines = {
    waiting_ped: 'Pre-existing Diseases Waiting Period: 36 (thirty six) months',
    waiting_maternity: 'Maternity Waiting Period: twenty-four months',
    waiting_specific: 'Waiting Period for Cataract: 24 (twenty four) months',
    grace_period: 'Grace Period: thirty days',
    pre_hospitalisation_days: 'Pre-hospitalisation: sixty days',
    post_hospitalisation_days: 'Post-hospitalisation: 90 (ninety) days',
  };
  const expected = { waiting_ped: 1095, waiting_maternity: 730, waiting_specific: 730, grace_period: 30, pre_hospitalisation_days: 60, post_hospitalisation_days: 90 };
  const read = text => extractFacts([{ id: 'p1-b0', page: 1, blockIndexes: [0], text }]).facts;
  for (const [factType, line] of Object.entries(lines)) {
    const found = read(line).filter(fact => fact.factType === factType);
    assert.deepEqual(found.map(fact => fact.value.days), [expected[factType]], line);
    const garbled = line.replace(/: .*/, ': 36 (thirty sixx) months');
    assert.deepEqual(read(garbled).filter(fact => fact.factType === factType), [], garbled);
  }
});

test('extractors read a waiting period printed after its exclusion code or clause number', () => {
  const rows = [
    ['waiting_ped', 'Pre-existing diseases waiting period | Excl01 36 months', 1095],
    ['waiting_ped', 'Pre-existing disease waiting period: Excl 01 - 36 months', 1095],
    ['waiting_ped', 'Pre-existing disease waiting period: Code Excl01 - 36 (thirty six) months', 1095],
    ['waiting_maternity', 'Maternity waiting period: Section 4.2 24 months', 730],
  ];
  for (const [factType, text, days] of rows) {
    const found = extractFacts([{ id: 'p1-b0', page: 1, blockIndexes: [0], text }]).facts.filter(fact => fact.factType === factType);
    assert.deepEqual(found.map(fact => fact.value?.days), [days], text);
  }
});

// Every entry point cuts its text to 4,000 characters (MAX_TEXT) before the token pass, so a longer input would only time the cut.
test('the token pass stays fast on 4,000 characters, the longest text the reader receives', () => {
  const fill = (unit, tail = '') => `${unit.repeat(Math.floor((4000 - tail.length) / unit.length))}${tail}`;
  const inputs = [
    fill(' ', '1 months'), fill('1 ', 'months'), fill('twenty ', 'months'), fill('1 months '), fill('1.', ' days'),
    fill('- ', '1 days'), fill('( ', 'days'), fill(') ', 'days'), `${'('.repeat(1990)}${')'.repeat(1990)} days`, fill('(1) days '),
  ];
  for (const text of inputs) {
    assert.ok(text.length <= 4000);
    const started = performance.now();
    valuesIn('duration', text);
    parse('duration', text);
    assert.ok(performance.now() - started < 100, `${text.slice(0, 20)}: ${Math.round(performance.now() - started)} ms`);
  }
});
