// Regression rows for the December 2026 privacy gate review: an identifier split inside a reference value, and a spaced
// date-of-birth label straight after a name. All values are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateText } from '../src/features/ai-analysis/privacy-evidence-gate.js';

const gate = text => gateText(text, { knownIdentifiers: [] }).text;

test('a split PAN that starts inside a reference value is fully masked', () => {
  const output = gate('Ref: CLM123-ABCPK 1234 F');
  assert.doesNotMatch(output, /ABCPK/);
  assert.doesNotMatch(output, /1234 F/);
  assert.doesNotMatch(output, /CLM123/);
});

test('a spaced date-of-birth label after a name still masks the date', () => {
  const output = gate('Doctor Ravi Kumar D. O. B.: 12 March 1980');
  assert.doesNotMatch(output, /12 March 1980/);
  assert.doesNotMatch(output, /1980/);
});

test('a plain reference value keeps its masked output', () => {
  assert.equal(gate('Ref: CLM123'), 'Ref: <IDENTIFIER_1>');
});

test('a plain doctor name keeps its masked output', () => {
  assert.equal(gate('Doctor Ravi Kumar'), 'Doctor <NAME_1>');
});

test('the household-name pass reads a spaced date-of-birth label after another person\'s name', () => {
  const output = gateText('Dr Anil Kapoor D. O. B.: 12 March 1980', { knownIdentifiers: [{ kind: 'NAME', value: 'Anil Mehra' }] }).text;
  assert.doesNotMatch(output, /Kapoor/);
  assert.doesNotMatch(output, /1980/);
});

for (const role of ['Doctor', 'Surgeon', 'Practitioner:']) {
  test(`a label after a one-word name never leaves the name readable (${role})`, () => {
    const output = gate(`${role} Ravi Mailing address: 12 Lake Road`);
    assert.doesNotMatch(output, /Ravi/);
    assert.doesNotMatch(output, /Lake Road/);
  });
}

test('the household-name pass keeps masking a one-word name that sits before a label', () => {
  const output = gateText('Dr Anil Mailing address: 12 Lake Road', { knownIdentifiers: [{ kind: 'NAME', value: 'Anil Mehra' }] }).text;
  assert.doesNotMatch(output, /Anil/);
  assert.doesNotMatch(output, /Lake Road/);
});
