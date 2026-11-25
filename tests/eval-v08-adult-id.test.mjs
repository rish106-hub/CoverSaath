// Tests for the V08 eval adult-id resolver: journey-state shape, create-household shape, env override, and the missing-id error.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveAdultId, ADULT_ID_NOT_FOUND } from '../scripts/live-run/v08-adult-id.mjs';

test('reads the owner id saved in the journey state without any env override', () => {
  assert.equal(resolveAdultId(null, {}, { householdId: 'household_1', ownerId: 'adult_1' }), 'adult_1');
});

test('reads owner.id from the create-household response shape', () => {
  assert.equal(resolveAdultId({ household: { id: 'household_1' }, owner: { id: 'adult_2' } }, {}), 'adult_2');
});

test('EVAL_ADULT_ID overrides every other source', () => {
  assert.equal(resolveAdultId({ owner: { id: 'adult_2' } }, { EVAL_ADULT_ID: 'adult_9' }, { ownerId: 'adult_1' }), 'adult_9');
});

test('the household read shape has no adult id, so it throws the clear error', () => {
  const householdReadBody = { household: { id: 'household_1' }, viewerRole: 'owner', members: [{ id: 'member_1' }] };
  assert.throws(() => resolveAdultId(householdReadBody, {}, {}), { message: ADULT_ID_NOT_FOUND });
  assert.equal(ADULT_ID_NOT_FOUND, 'eval-v08: adult id not found; set EVAL_ADULT_ID');
});

test('a blank override is ignored and nothing found still throws', () => {
  assert.throws(() => resolveAdultId(undefined, { EVAL_ADULT_ID: '  ' }, null), /adult id not found/);
});
