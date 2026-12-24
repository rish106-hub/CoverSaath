import test from 'node:test';
import assert from 'node:assert/strict';
import { factVerdict } from '../src/features/insurance-rules/fact-verdict.js';

// a8 base fix on the pure verdict. C1 round 2: a yes/no cover cell backs a Yes or No only when it is "<label>: <one closed value>" (bool-cell.js);
// any other unconfirmed cell gives Depends with a not-confirmed reason. C4: firmAllowed false gives Depends. C5: memberHoldingIds null gives Depends.
// Synthetic facts only.

const QUESTION = { maternity_covered: 'Is maternity covered?', day_care_covered: 'Is day care covered?', mental_health_covered: 'Is mental illness covered?' };
const run = (factKey, value, quote, extra = {}) => {
  const fact = { factKey, value: { value }, status: extra.status ?? 'extracted_unverified', sourceTier: 'own_pdf', sourceIds: ['f1'], holdingId: 'hold-a', entry: { type: 'bool' } };
  return factVerdict({ question: QUESTION[factKey], topicGroups: [{ keys: [factKey] }], facts: [fact], places: new Map([['f1', { page: 1, quote }]]), today: '2026-12-24', ...extra });
};

test('an unclear cell gives Depends with a not-confirmed reason, never the read value', () => {
  for (const [key, value, quote] of [
    ['maternity_covered', false, 'Maternity cover: Nil waiting period'], ['maternity_covered', true, 'Maternity Benefit: Covered as an optional add-on, not opted'],
    ['day_care_covered', true, 'Day Care Procedures: NA'], ['day_care_covered', false, 'Day care treatment: Nil'], ['mental_health_covered', false, 'Mental illness cover: Not applicable'],
    ['maternity_covered', false, 'Maternity Benefit: Not Opted'], ['maternity_covered', true, 'Maternity: Covered (Optional)'], ['maternity_covered', true, 'Maternity: Covered up to Rs 50,000'],
    ['maternity_covered', true, 'Maternity: Covered, no waiting period'], ['day_care_covered', true, 'Day care: Covered | Maternity: NA'], ['maternity_covered', false, 'Maternity: Yes / No'],
    ['maternity_covered', true, 'Maternity: Covered*'], ['maternity_covered', false, 'Maternity: No (pending)'],
    ['maternity_covered', false, 'Maternity Opted: No'], ['maternity_covered', true, 'Maternity Add-on: Covered'], ['maternity_covered', false, 'Excluded.'],
  ]) {
    const out = run(key, value, quote);
    assert.ok(out, quote);
    assert.equal(out.ruleResult.verdict, 'depends', quote);
    assert.match(out.text, /does not clearly say whether it covers/, quote);
    assert.doesNotMatch(out.text, /lists [\w -]+ as (?:not )?covered/, quote);
    assert.match(out.text, /not yet confirmed by you/, quote);
    assert.equal(out.ruleResult.inputs.some(input => input.basis === 'as_printed'), false, quote);
  }
});

test('plain cells keep their firm reading', () => {
  for (const [key, value, quote, verdict] of [
    ['maternity_covered', true, 'Maternity: Covered', 'covered'], ['day_care_covered', true, 'Day Care: Yes', 'covered'], ['mental_health_covered', false, 'Mental illness: Not Covered', 'not_covered'],
    ['maternity_covered', false, 'Maternity: Excluded.', 'not_covered'], ['maternity_covered', false, 'Maternity: Not Covered', 'not_covered'], ['day_care_covered', false, 'Day Care Procedures: No', 'not_covered'],
    ['maternity_covered', true, 'Maternity Benefit: Covered', 'covered'], ['mental_health_covered', true, 'Mental illness treatment: Yes', 'covered'],
  ]) assert.equal(run(key, value, quote).ruleResult.verdict, verdict, quote);
  // A plain cell that reads the opposite of the stored value is not as-printed: Depends, as before.
  assert.equal(run('maternity_covered', false, 'Maternity: Covered').ruleResult.verdict, 'depends');
});

test('the chat intake marker (value { unclear: true }) gives the same not-confirmed Depends', () => {
  const fact = { factKey: 'maternity_covered', value: { unclear: true, read: false }, status: 'extracted_unverified', sourceTier: 'own_pdf', sourceIds: ['f1'], holdingId: 'hold-a', entry: { type: 'bool' } };
  const out = factVerdict({ question: 'Is maternity covered?', topicGroups: [{ keys: ['maternity_covered'] }], facts: [fact], places: new Map([['f1', { page: 1, quote: 'Maternity cover: Nil waiting period' }]]), today: '2026-12-24' });
  assert.equal(out.ruleResult.verdict, 'depends');
  assert.match(out.text, /does not clearly say whether it covers maternity/);
});

test('a confirmed reading is the person\'s own and keeps its verdict even beside an unclear quote', () => {
  assert.equal(run('maternity_covered', false, 'Maternity cover: Nil', { status: 'user_confirmed' }).ruleResult.verdict, 'not_covered');
});

test('firmAllowed false (negated ask) and memberHoldingIds null (lost member scope) give Depends on a plain reading', () => {
  assert.equal(run('maternity_covered', true, 'Maternity: Covered', { firmAllowed: false }).ruleResult.verdict, 'depends');
  assert.equal(run('maternity_covered', false, 'Maternity: Not Covered', { firmAllowed: false }).ruleResult.verdict, 'depends');
  assert.equal(run('maternity_covered', false, 'Maternity: Not Covered', { memberHoldingIds: null }).ruleResult.verdict, 'depends');
  assert.equal(run('maternity_covered', false, 'Maternity: Not Covered', { memberHoldingIds: new Set(['hold-a']) }).ruleResult.verdict, 'not_covered');
  assert.equal(run('maternity_covered', false, 'Maternity: Not Covered').ruleResult.verdict, 'not_covered');
});
