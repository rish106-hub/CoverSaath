// Issue #250: labelled health and customer IDs written with odd grouping must be masked whole, while amounts and years that
// follow an ID cell must survive. Synthetic digits only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gateText, PRIVACY_EVIDENCE_GATE_VERSION } from '../src/features/ai-analysis/privacy-evidence-gate.js';

const gate = text => gateText(text, { knownIdentifiers: [] }).text;
const digitRuns = text => text.replace(/<[A-Z_]+_\d+>/g, '').match(/\d+/g) ?? [];

test('gate version is v14', () => assert.equal(PRIVACY_EVIDENCE_GATE_VERSION, 'knowvia-privacy-evidence-v14'));

test('UHID with spaced hyphens is fully masked', () => {
  assert.deepEqual(digitRuns(gate('UHID 2345 - 6789 - 0123 admitted')), []);
});

test('UHID with en and em dashes between groups is fully masked', () => {
  for (const dash of ['‐', '–', '—']) {
    assert.deepEqual(digitRuns(gate(`UHID 2345 ${dash} 6789 ${dash} 0123 admitted`)), [], dash);
  }
});

test('UHID with uneven groups (7-5-4) is fully masked', () => {
  assert.deepEqual(digitRuns(gate('UHID 2345678 90123 4567 admitted')), []);
});

test('UHID with 1-digit groups leaves no tail', () => {
  assert.deepEqual(digitRuns(gate('UHID 2 3 4 5 6 7 8 9 0 1 2 admitted')), []);
});

test('UHID with more than five groups leaves no tail', () => {
  assert.deepEqual(digitRuns(gate('UHID 23 45 67 89 01 23 45 admitted')), []);
  assert.deepEqual(digitRuns(gate('UHID 234 567 890 123 456 789 admitted')), []);
});

// A paragraph break (two or more newlines) ends the ID: a blank line is how a new field or sentence starts, so running
// across it would swallow unrelated numbers such as the next paragraph's amounts. The digits before the break are still
// masked by the plain ID rule; the group after the break is a known residual (reported in #250).
test('UHID split by a blank line: first-line digits masked, paragraph break ends the ID', () => {
  const out = gate('UHID 2345\n\n6789 0123');
  assert.ok(!out.includes('2345'), out);
  assert.match(out, /\n\n/);
});

// A real ID may hold round-looking or year-like groups, so none of these may leave a digit behind (no regression vs v12).
const MUST_MASK_VALUES = [
  '12 34 2024 2025', '12 34 50000 7890', '12345 50000 6789', '4321 20000 8765', '123456 654321 98765',
  '123456 123456 12345 6789', '1234 2024 2025', '5678 1234 2019 2020', '1234 5678 100000', '1234 25000 2024 2025',
];
for (const label of ['UHID', 'Policy No', 'Customer ID', 'Member ID']) {
  for (const value of MUST_MASK_VALUES) {
    for (const separator of [': ', ' ']) {
      test(`${label}${separator}${value} leaves no digit`, () => {
        assert.deepEqual(digitRuns(gate(`${label}${separator}${value} for the insured.`)), []);
      });
    }
  }
}

test('a real 4-4-4 ID with a year-like middle group is still masked whole', () => {
  assert.deepEqual(digitRuns(gate('UHID 2345 2024 0123')), []);
});
