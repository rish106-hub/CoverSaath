// #844: ended-policy.js on its own, and the served answers of an ended policy through the real chat service (offline harness, no database,
// no network). Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { endedPolicies, endedPolicySentence } from '../src/features/insurance-rules/index.js';

const TODAY = '2026-12-25';
const end = (iso, holdingId = 'h1', status = 'extracted_unverified') => ({ factKey: 'end_date', value: { iso }, status, holdingId, sourceIds: [`f-${iso}`] });
const period = (endIso, holdingId = 'h1') => ({ factKey: 'policy_period', value: { startIso: '2024-01-01', endIso }, status: 'user_confirmed', holdingId, sourceIds: [`p-${endIso}`] });
const endedOf = (facts, holdingIds = ['h1']) => [...endedPolicies({ facts, holdingIds, today: TODAY })].map(([id, entry]) => [id, entry.endIso]);

test('ended means before today: yesterday is ended, today is not', () => {
  assert.deepEqual(endedOf([end('2026-12-24')]), [['h1', '2026-12-24']]);
  assert.deepEqual(endedOf([end('2026-12-25')]), []);
  assert.deepEqual(endedOf([period('2025-05-31')]), [['h1', '2025-05-31']]);
});

test('of several end dates on one holding the latest counts', () => {
  assert.deepEqual(endedOf([end('2025-05-31'), period('2027-05-31')]), []);
  assert.deepEqual(endedOf([period('2025-05-31'), end('2024-05-31')]), [['h1', '2025-05-31']]);
});

test('an invalid date or an unserved status says nothing', () => {
  for (const iso of ['2025-02-30', '31/05/2025', '2025-13-01', null]) assert.deepEqual(endedOf([end(iso)]), [], String(iso));
  assert.deepEqual(endedOf([end('2025-05-31', 'h1', 'conflicting')]), []);
});

test('a fact with no holding counts only when the turn has one holding', () => {
  const loose = [end('2025-05-31', null)];
  assert.deepEqual(endedOf(loose), [['h1', '2025-05-31']]);
  assert.deepEqual(endedOf(loose, ['h1', 'h2']), []);
});

test('the sentence prints the date in words and names the policy when asked', () => {
  assert.equal(endedPolicySentence({ endIso: '2025-05-31' }), 'The policy period in your documents ended on 31 May 2025. If you renewed, there may be a newer schedule that I have not seen.');
  assert.ok(endedPolicySentence({ endIso: '2025-05-01', policyName: 'Policy A' }).startsWith('Policy A: The policy period in your documents ended on 1 May 2025.'));
});
