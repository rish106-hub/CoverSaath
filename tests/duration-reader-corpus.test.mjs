// Two-direction corpus for the duration reader: what a policy may print that must be counted, and what must stay unread.
// It exists because a half-read compound number ("thirty six" counted as 6) gives a family a wrong waiting period.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasUnreadDuration, parse, scan, valuesIn } from '../src/features/policy-facts/normalisers.js';
import { extractFacts } from '../src/features/policy-facts/deterministic-extractors.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/duration-reader-corpus.json', import.meta.url), 'utf8'));
const daysIn = text => valuesIn('duration', text).map(value => value.days);

test('corpus is large enough in both directions', () => {
  assert.ok(corpus.mustRead.length >= 60);
  assert.ok(corpus.mustStayUnread.length >= 60);
});

test('corpus: each must-read text gives exactly its one duration, once or restated', () => {
  const wrong = corpus.mustRead.filter(row => JSON.stringify([...new Set(daysIn(row.text))]) !== JSON.stringify([row.days]));
  assert.deepEqual(wrong.map(row => [row.text, row.days, daysIn(row.text)]), []);
});

test('corpus: each must-stay-unread text gives no duration', () => {
  // A printed "nil" or "none" still reads as no wait; only the count beside it has to stay unread.
  const read = corpus.mustStayUnread.filter(row => daysIn(row.text).some(days => days > 0 || !/\b(?:nil|none)\b/iu.test(row.text)));
  assert.deepEqual(read.map(row => [row.text, daysIn(row.text)]), []);
});

test('parse applies the same guard to a raw segment, and scan returns a readable phrase whole', () => {
  for (const segment of ['12 to 24 months', '2.5 years', 'fourty eight months', '36 (thirty) months', '2 years 6 (sixx) months']) {
    assert.equal(parse('duration', segment), null, segment);
  }
  assert.deepEqual(scan('duration', 'Wait: 2 years 6 months from inception'), ['2 years 6 months']);
  assert.equal(parse('duration', '2 years 6 months').days, 910);
});

test('extractors never state a partial waiting, grace or hospitalisation period', () => {
  const lines = {
    waiting_ped: 'Pre-existing Diseases Waiting Period: 36 (thirty six) months',
    waiting_maternity: 'Maternity Waiting Period: twenty-four (24) months',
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
    ['waiting_maternity', 'Maternity waiting period: Section 4.2 24 months', 730],
  ];
  // A code joined by a dash to a count the earlier reader could not read is a second number, so that one stays unread.
  assert.deepEqual(factsOf('waiting_ped', 'Pre-existing disease waiting period: Code Excl01 - 36 (thirty six) months'), []);
  for (const [factType, text, days] of rows) {
    const found = extractFacts([{ id: 'p1-b0', page: 1, blockIndexes: [0], text }]).facts.filter(fact => fact.factType === factType);
    assert.deepEqual(found.map(fact => fact.value?.days), [days], text);
  }
});

const factsOf = (factType, text) => extractFacts([{ id: 'p1-b0', page: 1, blockIndexes: [0], text }]).facts.filter(fact => fact.factType === factType);

test('a text that opens with a dash is read without an error', () => {
  for (const text of ['-36 (thirty six) months', '- thirty six months', '—15 days']) assert.doesNotThrow(() => hasUnreadDuration(text), text);
});

test('a phrase is reported unread when it cannot be counted, and offsets cut the printed characters', () => {
  for (const text of ['9 months for plan A, 24/36 months for plan B', '6 months 2 years', '1201 days', '12 to 24 months']) assert.equal(hasUnreadDuration(text), true, text);
  for (const text of ['36 months', '2 years 6 months', 'no period here', 'nil']) assert.equal(hasUnreadDuration(text), false, text);
  assert.deepEqual(scan('duration', 'Wait: thirty\u2011six (36) mon\u00adths only'), ['thirty\u2011six (36) mon\u00adths']);
});

test('a cell with one readable and one unread duration gives no fact', () => {
  const rows = [
    ['waiting_maternity', 'Maternity Waiting Period: 9 months for plan A, 24/36 months for plan B'],
    ['grace_period', 'Grace Period: 15 days for monthly mode, 30/60 days for other modes'],
  ];
  for (const [factType, text] of rows) assert.deepEqual(factsOf(factType, text), [], text);
});

test('a printed upper bound gives no waiting period in figures, words or both', () => {
  for (const bound of ['up to 36 months', 'up to 36 (thirty six) months', 'up to thirty six months', 'maximum of twenty-four months', 'not exceeding thirty\u2011six months']) {
    assert.deepEqual(factsOf('waiting_ped', `Pre-existing Disease Waiting Period: ${bound}`), [], bound);
  }
  assert.deepEqual(factsOf('waiting_ped', 'Pre-existing Disease Waiting Period: thirty six (36) months').map(fact => fact.value.days), [1095]);
});

test('a printed upper bound given only in brackets gives no waiting period', () => {
  for (const bound of ['not exceeding [36] months', 'not exceeding (36) months', 'not more than [24] months', 'maximum: [24] months']) {
    assert.deepEqual(factsOf('waiting_maternity', `Maternity Waiting Period: ${bound}`), [], bound);
  }
});

test('a count restated in brackets still gives one fact, in old and new number words', () => {
  for (const [text, days] of [['Grace Period: 30 days (thirty days)', 30], ['Grace Period: 15 days (fifteen days)', 15]]) {
    assert.deepEqual(factsOf('grace_period', text).map(fact => fact.value.days), [days], text);
  }
  assert.deepEqual(factsOf('grace_period', 'Grace Period: 15 days (sixteen days)'), []);
});

// Every entry point cuts its text to 4,000 characters (MAX_TEXT) before the token pass, so a longer input would only time the cut.
test('the token pass stays fast on 4,000 characters, the longest text the reader receives', () => {
  const fill = (unit, tail = '') => `${unit.repeat(Math.floor((4000 - tail.length) / unit.length))}${tail}`;
  const inputs = [
    fill(' ', '1 months'), fill('1 ', 'months'), fill('twenty ', 'months'), fill('1 months '), fill('1.', ' days'),
    fill('- ', '1 days'), fill('( ', 'days'), `sec ${'1.'.repeat(1000)}1 ${'thirty days '.repeat(160)}`, fill(') ', 'days'), `${'('.repeat(1990)}${')'.repeat(1990)} days`, fill('(1) days '),
  ];
  for (const text of inputs) {
    assert.ok(text.length <= 4000);
    const started = performance.now();
    valuesIn('duration', text);
    parse('duration', text);
    assert.ok(performance.now() - started < 100, `${text.slice(0, 20)}: ${Math.round(performance.now() - started)} ms`);
  }
});
