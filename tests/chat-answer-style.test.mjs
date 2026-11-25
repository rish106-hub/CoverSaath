import test from 'node:test';
import assert from 'node:assert/strict';
import { pageRefFor, styleAnswer } from '../src/features/insurance-rules/chat-answer-style.js';

test('three sentences become two', () => {
  assert.equal(styleAnswer('One. Two. Three.', { pageRef: null }), 'One. Two.');
});
test('existing page reference is removed and a single one appended', () => {
  const out = styleAnswer('Waiting is 30 days (policy wording, page 3). Other.', { pageRef: 12 });
  assert.equal(out, 'Waiting is 30 days. Other (policy wording, page 12).');
  assert.equal(out.match(/policy wording, page/g).length, 1);
});
test('page reference format is exact', () => {
  assert.equal(styleAnswer('Yes, it is covered.', { pageRef: 12 }), 'Yes, it is covered (policy wording, page 12).');
});
test('long input stays within 280 characters including the reference', () => {
  const out = styleAnswer(`${'word '.repeat(80)}end.`, { pageRef: 12 });
  assert.ok(out.length <= 280, String(out.length));
  assert.ok(out.endsWith('(policy wording, page 12).'));
  assert.ok(styleAnswer('word '.repeat(80), { pageRef: null }).length <= 280);
});
test('long quoted span shortened, short quote kept', () => {
  const long = `"${'a'.repeat(61)}"`;
  assert.ok(styleAnswer(`Covered ${long} as stated.`, { pageRef: null }).includes('a…"'));
  assert.ok(styleAnswer('Called "day care" cover.', { pageRef: null }).includes('"day care"'));
});
test('empty body returns the original text', () => {
  assert.equal(styleAnswer('', { pageRef: 4 }), '');
});
const DIALYSIS = 'Expenses related to dialysis are covered when the treatment is taken as an in-patient at a network hospital and is medically necessary as certified by the treating doctor.';
test('one long quote keeps its content as a prefix of itself', () => {
  assert.ok(DIALYSIS.length > 100);
  const out = styleAnswer(`It says: "${DIALYSIS}"`, { pageRef: 4 });
  const m = out.match(/"([^"]*)…"/);
  assert.ok(m, out);
  assert.ok(DIALYSIS.startsWith(m[1]));
  assert.ok(m[1].length <= 60 && m[1].split(' ').length >= 5, out);
  assert.ok(out.endsWith(' (policy wording, page 4).'));
  assert.ok(out.length <= 280);
});
test('paraphrase kept, long quote shortened', () => {
  const out = styleAnswer(`Dialysis is covered. The wording reads "${DIALYSIS}"`, { pageRef: null });
  assert.ok(out.startsWith('Dialysis is covered. The wording reads "Expenses related to dialysis'), out);
  assert.ok(out.includes('…"'));
});
test('short quote untouched', () => {
  assert.equal(styleAnswer('It says: "dialysis is covered".', { pageRef: null }), 'It says: "dialysis is covered".');
});
test('styling is idempotent and adds no digits except the page', () => {
  for (const input of [`It says: "${DIALYSIS}"`, `Covered. "${DIALYSIS}" Done. Extra.`, 'Waiting is 30 days. Other. Third.']) {
    const once = styleAnswer(input, { pageRef: 4 });
    assert.equal(styleAnswer(once, { pageRef: 4 }), once);
    assert.equal(once.replace(/\(policy wording, page 4\)/, '').replace(/\D/g, ''), input.replace(/\D/g, '').slice(0, once.replace(/\(policy wording, page 4\)/, '').replace(/\D/g, '').length));
  }
});
test('a bare lead-in is never returned as the answer', () => {
  const out = styleAnswer('It says: (policy wording, page 3).', { pageRef: 3 });
  assert.ok(out.length > 0);
});
test('null pageRef adds no reference', () => {
  assert.ok(!styleAnswer('Yes.', { pageRef: null }).includes('policy wording'));
});
test('numbers are preserved', () => {
  assert.equal(styleAnswer('30 days. Second. Third.', { pageRef: null }), '30 days. Second.');
});
test('pageRefFor picks the first cited insurer line page', () => {
  const lines = [{ id: 'insurer:a', page: 5 }, { id: 'insurer:b', page: 9 }];
  assert.equal(pageRefFor(['own', 'insurer:b', 'insurer:a'], lines), 9);
});
test('pageRefFor without an insurer cite is null', () => {
  assert.equal(pageRefFor(['own'], [{ id: 'insurer:a', page: 5 }]), null);
  assert.equal(pageRefFor([], []), null);
});

test('a dropped negating sentence returns the original text unstyled', () => {
  const text = 'Yes, it is covered. Room rent is capped. Pre-existing disease is not covered in the first year.';
  assert.equal(styleAnswer(text, { pageRef: 3 }), text);
});
test('a 280-char cut gets an ellipsis; a cut-off negation returns the original', () => {
  const plain = styleAnswer(`${'word '.repeat(80)}end.`, { pageRef: 12 });
  assert.ok(plain.length <= 280 && plain.includes('…'));
  const neg = `${'word '.repeat(60)}but this is not covered at all.`;
  assert.equal(styleAnswer(neg, { pageRef: 12 }), neg);
});
