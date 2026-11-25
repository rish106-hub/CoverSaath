import test from 'node:test';
import assert from 'node:assert/strict';
import { citesOnlyOffTopicFacts } from '../src/backend/services/chat-v1-service.js';
import { residualTerms } from '../src/features/insurance-rules/clause-answer.js';

// Regression for the main CI break after #254: a general waiting-period question was answered with the room rent limit because the model cited
// only a fact of another topic. These are pure checks (no database, no model, no network).

const WAITING_KEYS = ['waiting_initial', 'waiting_ped', 'waiting_specific'];
const roomRentFact = { factKey: 'room_rent_limit' };
const initialWaitingFact = { factKey: 'waiting_initial' };

test('a model answer that cites only a fact of another topic is rejected when the asked topic has a stored fact', () => {
  assert.equal(citesOnlyOffTopicFacts({ answersTopic: true, primaryKeys: WAITING_KEYS, usedFacts: [roomRentFact], usedChunks: [] }), true);
});

test('a cited fact of the asked topic, or any cited passage, keeps the model answer', () => {
  assert.equal(citesOnlyOffTopicFacts({ answersTopic: true, primaryKeys: WAITING_KEYS, usedFacts: [roomRentFact, initialWaitingFact], usedChunks: [] }), false);
  assert.equal(citesOnlyOffTopicFacts({ answersTopic: true, primaryKeys: WAITING_KEYS, usedFacts: [roomRentFact], usedChunks: ['chunk-1'] }), false);
});

test('with no stored fact of the asked topic, a neighbouring fact is left alone', () => {
  assert.equal(citesOnlyOffTopicFacts({ answersTopic: false, primaryKeys: WAITING_KEYS, usedFacts: [roomRentFact], usedChunks: [] }), false);
  assert.equal(citesOnlyOffTopicFacts({ answersTopic: true, primaryKeys: WAITING_KEYS, usedFacts: [], usedChunks: [] }), false);
});

test('residualTerms: "all" is a quantifier, not something asked beyond the stored values', () => {
  assert.deepEqual(residualTerms('What are all my waiting periods?', ['a waiting period', 'waiting']), []);
  assert.ok(residualTerms('List all the waiting periods in my policy wording.', ['a waiting period', 'waiting']).length > 0);
});
