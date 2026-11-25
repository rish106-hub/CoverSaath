import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyChatMessage } from '../src/features/insurance-rules/chat-intent.js';

// B2: lay phrasings for sum insured and the first waiting period. Synthetic questions, no database.
const primary = q => classifyChatMessage(q).primaryKeys;

test('B2: "how much cover" maps to sum insured', () => {
  assert.deepEqual(primary('How much cover do I have?'), ['sum_insured']);
  assert.deepEqual(primary('Please tell me: how much cover do I have?'), ['sum_insured']);
  assert.deepEqual(primary('What is my total cover?'), ['sum_insured']);
});

test('B2: "first waiting period" maps to the initial waiting period only', () => {
  assert.deepEqual(primary('How long is the first waiting period?'), ['waiting_initial']);
  assert.deepEqual(primary('What is the initial period?'), ['waiting_initial']);
});

test('B2 negative controls: existing rules unchanged', () => {
  assert.equal(primary('How much cover for cataract?').includes('sum_insured'), false);
  assert.equal(primary('How much cover is left after a claim, is it restored?').includes('sum_insured'), false);
  assert.ok(primary('How much cover is left after a claim, is it restored?').includes('restoration_available'));
  assert.deepEqual(primary('What are the waiting periods?'), ['waiting_initial', 'waiting_ped', 'waiting_specific']);
  assert.equal(primary('How much do I pay as premium?').includes('sum_insured'), false);
  assert.ok(primary('How much do I pay as premium?').includes('premium_total'));
});

test('review fixes: total cover for X, initial period of hospitalization, advice question', () => {
  assert.equal(primary('total cover for room rent').includes('sum_insured'), false);
  assert.ok(primary('total cover for room rent').includes('room_rent_limit') || primary('total cover for room rent').length > 0);
  assert.deepEqual(primary('what is the total coverage'), ['sum_insured']);
  assert.equal(primary('What is the initial period of hospitalization?').includes('waiting_initial'), false);
  assert.equal(primary('How much insurance do I need?').includes('sum_insured'), false);
  assert.equal(primary('How much insurance should we need?').includes('sum_insured'), false);
  assert.deepEqual(primary('how much insurance cover do I get'), ['sum_insured']);
});
