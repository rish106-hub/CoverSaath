import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchDocument, normaliseText, regulatorRow, IRDAI_MATCH_CODES,
} from '../src/features/policy-record/product-read/irdai-standard-match.js';
import { IRDAI_STANDARD_EXCLUSIONS } from '../src/features/policy-record/product-read/irdai-standard-exclusions.js';
import { REGULATOR_TERM_KEYS, TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';
import { SYNTHETIC_ROWS } from './helpers/irdai-standard-match-corpus.mjs';

// IRDAI standard exclusion match (TPR W3e). Synthetic insurer lines and IRDAI 2019 standard text only (fixture
// tests/helpers/irdai-standard-match-corpus.mjs, rows S01-S47). FOR LEGAL REVIEW.
// Two directions: must_match rows keep their marks; must_stay_out rows never carry a mark on the changed code (a wrong "No").

const corpus = { rows: SYNTHETIC_ROWS };

for (const row of corpus.rows) {
  test(`${row.id}: ${row.direction} ${row.rule}`, () => {
    const { codes } = matchDocument({ pages: row.pages, modelRows: row.modelRows ?? [], caseFold: row.caseFold === true, ...(row.codes ? { codes: row.codes } : {}) });
    for (const [code, want] of Object.entries(row.expect)) {
      const got = codes[code];
      assert.ok(got, `${row.id} ${code} missing`);
      assert.equal(got.match, want.match, `${row.id} Excl${code} match: ${JSON.stringify(got.reasons)}`);
      assert.equal(got.marked, want.marked, `${row.id} Excl${code} marked: ${JSON.stringify(got.evidence)}`);
      if (want.reason) assert.ok(got.reasons.includes(want.reason), `${row.id} Excl${code} reason ${want.reason}: ${JSON.stringify(got.reasons)}`);
    }
  });
}

test('W3e-01: the corpus has both directions and every must_stay_out row names a code that stays unmarked', () => {
  const directions = new Set(corpus.rows.map(row => row.direction));
  assert.deepEqual([...directions].sort(), ['must_match', 'must_stay_out']);
  for (const row of corpus.rows.filter(one => one.direction === 'must_stay_out')) {
    assert.ok(Object.values(row.expect).some(want => want.marked === false), row.id);
  }
});

test('W3e-02: scope is Excl04 to Excl18 and maps to the exclusion keys only', () => {
  assert.deepEqual([...IRDAI_MATCH_CODES], ['04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18']);
  assert.deepEqual([...REGULATOR_TERM_KEYS], IRDAI_MATCH_CODES.map(code => `excl.${code}`));
  assert.equal(IRDAI_STANDARD_EXCLUSIONS['02'].openList, true);
});

test('W3e-03: normalisation is the closed list only (no case, quote or dash folding)', () => {
  assert.equal(normaliseText('a) Expenses\u00a0 related').s, '\u00b6 Expenses related');
  assert.equal(normaliseText('co-\nmorbidities').s, '\u21b5 co-morbidities');
  assert.equal(normaliseText('treat\u00adment').s, '\u21b5 treatment');
  assert.equal(normaliseText('\u201cQuoted\u201d \u2013 Text').s, '\u21b5 \u201cQuoted\u201d \u2013 Text');
  assert.equal(normaliseText('EXPENSES').s, '\u21b5 EXPENSES');
});

test('W3e-04: a marked code gives one storable row with the regulator trust; an unmarked code gives none', () => {
  const row = corpus.rows.find(one => one.id === 'S01');
  const { codes } = matchDocument({ pages: row.pages });
  const stored = regulatorRow({ fssVersionId: 'fss-syn-1', documentSha256: 'a'.repeat(64), result: codes['18'], catalogueVersion: TERM_CATALOGUE_VERSION });
  assert.equal(stored.trust, 'regulator_standard');
  assert.equal(stored.reader, 'irdai_match');
  assert.equal(stored.term_key, 'excl.18');
  assert.equal(stored.status, 'not_covered');
  assert.equal(stored.headline, true);
  assert.deepEqual([stored.guard_flags, stored.conditions, stored.exceptions], [[], [], []]);
  const pageText = row.pages[stored.page_number - 1].text;
  assert.equal([...pageText].slice(stored.char_start, stored.char_end).join(''), stored.quote);
  assert.ok([...stored.quote].length >= 12 && [...stored.quote].length <= 200);
  assert.equal(regulatorRow({ fssVersionId: 'fss-syn-1', documentSha256: 'a'.repeat(64), result: { ...codes['18'], marked: false }, catalogueVersion: TERM_CATALOGUE_VERSION }), null);
});

test('W3e-05: pure and total: empty or odd input refuses every code, never throws', () => {
  for (const pages of [undefined, [], [{ page_number: 1, page_sha256: 'a'.repeat(64), text: '' }]]) {
    const { codes } = matchDocument({ pages });
    assert.ok(Object.values(codes).every(result => result.marked === false));
  }
});
