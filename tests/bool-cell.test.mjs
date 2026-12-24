import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOL_COVER_STEMS, boolCellReading } from '../src/features/insurance-rules/bool-cell.js';

// a8 base fix C1 round 2: a yes/no cover cell holds a reading only when the text after "<label>:" is exactly one closed whole value
// (Covered, Yes, Available, Included / Not covered, No, Not available, Excluded) with nothing, whitespace or one full stop after it. Synthetic quotes only.

test('plain cells read their value', () => {
  for (const [key, quote, reading] of [
    ['maternity_covered', 'Maternity: Covered', true], ['day_care_covered', 'Day Care: Yes', true], ['mental_health_covered', 'Mental illness: Not Covered', false],
    ['maternity_covered', 'Maternity: Excluded.', false], ['maternity_covered', 'Maternity Benefit: Available', true], ['day_care_covered', 'Day care procedures: Included', true],
    ['maternity_covered', 'Maternity : NOT  COVERED .', false], ['day_care_covered', 'Day Care Procedures: No', false], ['maternity_covered', 'Maternity Benefit: Not Available', false],
    ['restoration_available', 'Restore Benefit: Yes', true], ['cashless_non_network', 'Cashless Treatment: No', false], ['maternity_covered', 'Maternity hospitalisation expenses: Covered', true],
    ['mental_health_covered', 'Mental illness treatment: Yes', true], ['maternity_covered', 'Maternity: Co\u200bvered', true], ['maternity_covered', '  Maternity: Covered  ', true],
    // Round 3b: each topic's own closed words (mental health "health"; cashless "at non-network hospitals"; restoration "of sum insured").
    ['mental_health_covered', 'Mental health treatment: Yes', true], ['mental_health_covered', 'Mental health: Covered', true],
    ['cashless_non_network', 'Cashless at non-network hospitals: No', false], ['restoration_available', 'Restoration of Sum Insured: Yes', true],
  ]) assert.equal(boolCellReading(key, quote), reading, quote);
  // Topic words are closed per topic and exact: another topic's word, a near phrase or a free word is still unclear.
  for (const [key, quote] of [['maternity_covered', 'Maternity health: Covered'], ['cashless_non_network', 'Cashless at network hospitals: No'],
    ['cashless_non_network', 'Cashless at non-network: Yes'], ['restoration_available', 'Restoration of the sum insured: Yes'], ['mental_health_covered', 'Mental health opted: Yes']]) {
    assert.equal(boolCellReading(key, quote), null, quote);
  }
});

test('any other text after the label is unclear', () => {
  for (const quote of ['Maternity cover: Nil waiting period', 'Maternity Benefit: Covered as an optional add-on, not opted', 'Maternity: NA', 'Maternity: N/A', 'Maternity: Nil',
    'Maternity: Not applicable', 'Maternity: Covered up to Rs 50,000', 'Maternity: Covered, no waiting period', 'Maternity: Covered - see section 4', 'Maternity: Covered (Optional)',
    'Maternity: Covered*', 'Maternity: Yes / No', 'Maternity: Yes/No', 'Maternity: No (pending)', 'Maternity: Covered | Day care: No', 'Maternity: Covered, Waiting period: Nil',
    'Maternity: Covered after 9 months', 'Maternity: Opted', 'Maternity: Not Opted', 'Maternity: -', 'Maternity:', 'Maternity: Covered!', 'Maternity: Covered..', 'Maternity: Yes, No',
    'Maternity Benefit Day Care: No', 'Excluded.', 'Covered', 'Maternity: N\u200bA', 'Maternity: Covered\nDay care: Nil',
    // Two labels of the topic: unclear, never the reading of whichever cell matches.
    // The label is closed: only filler words (benefit, cover, expenses, treatment, ...) between the stem and the colon, and nothing before the stem.
    'Maternity Opted: No', 'Maternity Add-on: Covered', 'Optional Maternity Cover: Yes', 'Maternity Rider: Yes', 'Maternity waiting: No', 'Maternity Benefit Nilkanth: Covered',
    'Maternity sub-limit: No', 'Maternity excluded: No', 'Section 3 Maternity: Covered',
    'Maternity: Nil\nMaternity add-on: Covered', 'Maternity: Covered up to Rs 50,000; Delivery: Yes', 'Maternity: Yes | Maternity: No', 'Maternity | Covered', 'Maternity - Covered']) {
    assert.equal(boolCellReading('maternity_covered', quote), null, quote);
  }
});

test('a key that is not a cover key, or a missing quote, has no reading', () => {
  assert.equal(boolCellReading('addons_section_read', 'Add-on section: Yes'), null);
  assert.equal(boolCellReading('maternity_covered', null), null);
  assert.deepEqual(Object.keys(BOOL_COVER_STEMS), ['maternity_covered', 'day_care_covered', 'mental_health_covered', 'restoration_available', 'cashless_non_network']);
});
