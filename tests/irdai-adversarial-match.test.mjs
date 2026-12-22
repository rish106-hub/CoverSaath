import test from 'node:test';
import assert from 'node:assert/strict';
import { matchDocument } from '../src/features/policy-record/product-read/irdai-standard-match.js';
import { IRDAI_ADVERSARIAL_ROWS } from './helpers/irdai-adversarial-corpus.mjs';

// TPR W3e adversarial rows (A01-A50, A33b): stories, negations, modifiers near a clause, later items, waivers, near-synonyms,
// add-on buy-backs, code-spelling tricks, schedule rows, cross-key reads. Synthetic text only. A wrong "No" is a must_stay_out code
// that carries a mark. FOR LEGAL REVIEW.

for (const row of IRDAI_ADVERSARIAL_ROWS) {
  test(`${row.id}: ${row.direction} ${row.attack_class ?? ''} ${row.rule}`, () => {
    const { codes } = matchDocument({ pages: row.pages, modelRows: row.modelRows ?? [] });
    for (const [code, want] of Object.entries(row.expect)) {
      const got = codes[code];
      assert.ok(got, `${row.id} Excl${code} missing`);
      assert.equal(got.match, want.match, `${row.id} Excl${code} match: ${JSON.stringify(got.reasons)}`);
      assert.equal(got.marked, want.marked, `${row.id} Excl${code} marked: ${JSON.stringify(got.reasons)}`);
    }
  });
}

// must_match coverage lives in the S rows (irdai-standard-match.test.mjs); every row here attacks a mark.
test('W3e-A00: the adversarial set holds 50 rows and each expects at least one unmarked code', () => {
  assert.equal(IRDAI_ADVERSARIAL_ROWS.length, 50);
  for (const row of IRDAI_ADVERSARIAL_ROWS) assert.ok(Object.values(row.expect).some(want => want.marked === false), row.id);
});
