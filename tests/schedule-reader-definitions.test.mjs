// EB-A5a: the schedule reader must yield no fact for definition sentences and NCB cap/rate text,
// and must keep reading every correct twin. Rows come from the frozen corpus helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as extractors from '../src/features/policy-facts/deterministic-extractors.js';
import { ROWS } from './helpers/schedule-reader-a5a-corpus.mjs';

const chunk = text => ({ id: 'c1', page: 1, blockIndexes: [0], text });
const show = mod => text => mod.extractFacts([chunk(text)]).facts.filter(f => f.state !== 'unknown').map(f => `${f.factType}/${f.scopeKey || "-"}=${f.state === 'conflicting' ? 'CONFLICT' : JSON.stringify(f.value.days ?? f.value.bp ?? f.value.amountMinor ?? f.value.text ?? f.value.value ?? f.value)}`).sort().join(' ; ') || 'none';
const read = show(extractors);

for (const [id, set, text, expected] of ROWS) {
  test(`${id} (${set})`, () => {
    assert.equal(read(text), expected);
  });
}

test('corpus row counts per set and fail-safe expectations', () => {
  const count = set => ROWS.filter(row => row[1] === set).length;
  assert.equal(count('out'), 69);
  assert.equal(count('in'), 55);
  assert.equal(count('cost'), 5);
  assert.equal(count('residual'), 1);
  // Three out rows hold a second, genuine row: the wrong read stays out, the genuine fact is still read.
  const notNone = ROWS.filter(r => (r[1] === 'out' || r[1] === 'cost') && r[3] !== 'none').map(r => [r[0], r[3]]);
  assert.deepEqual(notNone, [['A-O24', 'grace_period/-=30'], ['A-O40', 'free_look_period/-=15'], ['B-O24', 'ncb_max/-=5000']]);
});
