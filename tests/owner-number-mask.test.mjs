// Proves the owner-text number mask: any-script and dotted digit runs are hidden in owner passages and read-facts quotes,
// while the read-facts value itself stays readable (#581 DPDP audit minors).
import test from 'node:test';
import assert from 'node:assert/strict';
import { maskOwnerNumbers, maskAroundValue } from '../src/backend/services/policy-evidence-service.js';

const masked = [
  ['DOB 01.04.1980 here', 'DOB [hidden] here'],
  ['mobile ९८७६५४३२१० call', 'mobile [hidden] call'],
  ['claim no 1234.5678.90', 'claim no [hidden]'],
  ['phone 98765-43210', 'phone [hidden]'],
  ['write to a.b@example.com', 'write to [hidden]']
];
for (const [input, expected] of masked) {
  test(`maskOwnerNumbers hides personal numbers: ${input}`, () => assert.equal(maskOwnerNumbers(input), expected));
}
for (const input of ['Sum insured Rs. 5,00,000', 'see section 4.1.2', 'cover 3.5 lakh']) {
  test(`maskOwnerNumbers keeps ordinary text: ${input}`, () => assert.equal(maskOwnerNumbers(input), input));
}

test('maskAroundValue hides digits after the value', () =>
  assert.equal(maskAroundValue('Sum Insured | 500000 for policy 1234567890', '500000'), 'Sum Insured | 500000 for policy [hidden]'));
test('maskAroundValue keeps a date value and hides the next date', () =>
  assert.equal(maskAroundValue('Policy period 01.04.2026 to 31.03.2027', '01.04.2026'), 'Policy period 01.04.2026 to [hidden]'));
test('maskAroundValue leaves short text unchanged', () =>
  assert.equal(maskAroundValue('Room rent 1% of sum insured', '1%'), 'Room rent 1% of sum insured'));
test('maskAroundValue returns null when the value is absent', () =>
  assert.equal(maskAroundValue('no value here', '500000'), null));
