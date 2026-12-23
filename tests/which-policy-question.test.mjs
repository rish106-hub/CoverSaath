// Tests for readWhichPolicyQuestion (TPR W6d): the closed reader of "which of my policies covers X".
// They exist to hold the rule that a question which is not a which-policy comparison is never read as one.
// All inputs are invented text.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readWhichPolicyQuestion, fillQuestionForm, WHICH_POLICY_TYPOS, WHICH_POLICY_TOPICS, WHICH_POLICY_MEMBERS, FORM_ITEMS,
} from '../src/features/policy-record/question-form.js';
import {
  isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion, schedulePointerAnswer,
} from '../src/features/insurance-rules/chat-intent.js';
import { isHistoryQuestion, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { WHICH_POLICY_COMPARE_ROWS, WHICH_POLICY_NOT_ROWS } from './helpers/which-policy-corpus.mjs';
import { WHICH_POLICY_ADVERSARIAL_ROWS } from './helpers/which-policy-adversarial.mjs';

const adversarialNot = WHICH_POLICY_ADVERSARIAL_ROWS.filter(row => row.label === 'not');
const adversarialCompare = WHICH_POLICY_ADVERSARIAL_ROWS.filter(row => row.label === 'compare');

test('WP-T1 no fixed or adversarial not-row is read as a which-policy question', () => {
  const rows = [...WHICH_POLICY_NOT_ROWS.map(([id, , message]) => ({ id, message })), ...adversarialNot];
  for (const { id, message } of rows) {
    const result = readWhichPolicyQuestion(message);
    assert.notEqual(result.reason, null, id);
    assert.deepEqual(result.asks, [], id);
    assert.equal(result.topic, null, id);
  }
});

test('WP-T2 every fixed compare row except P30 gives its topic and asks', () => {
  for (const [id, , message, topic, asks] of WHICH_POLICY_COMPARE_ROWS) {
    const result = readWhichPolicyQuestion(message);
    // P30 stays refused under decision 6 of the design: only misspellings that are not real words are folded, and "polices" is one.
    if (id === 'P30') {
      assert.notEqual(result.reason, null, id);
      continue;
    }
    assert.deepEqual({ reason: result.reason, topic: result.topic, asks: result.asks }, { reason: null, topic, asks }, id);
  }
});

test('WP-T3 every adversarial compare row gives its topic, asks and member', () => {
  for (const { id, message, topic, asks, member } of adversarialCompare) {
    const result = readWhichPolicyQuestion(message);
    assert.deepEqual(
      { reason: result.reason, topic: result.topic, asks: result.asks, member: result.member },
      { reason: null, topic, asks, member },
      id,
    );
  }
});

test('WP-T4 a message that any decline accepts is refused as declined', () => {
  const declines = [
    ['registry id', isRegistryIdQuestion, 'What is the UIN of the policy which covers maternity?'],
    ['claim decision', isClaimDecisionQuestion, 'Which policy will settle my cataract claim?'],
    ['personal data', isPersonalDataQuestion, 'my phone number on the policy which covers maternity'],
    ['medical advice', text => scopeDecline(text) === 'medical_advice', 'Which medicine should I take after cataract surgery?'],
    ['product advice', text => scopeDecline(text) === 'product_advice', 'Which insurer should I buy for maternity?'],
    ['other insurer', text => scopeDecline(text) === 'other_insurer', 'Compare my policy with Star Health for maternity'],
    ['off topic', text => scopeDecline(text) === 'off_topic', 'Can I get a home loan for maternity?'],
    ['schedule pointer', text => schedulePointerAnswer(text) !== null, 'Which policy covers maternity and who is my nominee?'],
    ['identity', isIdentityQuestion, 'Which policy do I have for maternity?'],
    ['history', isHistoryQuestion, 'What did I ask earlier about maternity?'],
  ];
  for (const [name, accepts, message] of declines) {
    assert.ok(accepts(message), `${name}: the decline accepts the input`);
    assert.equal(readWhichPolicyQuestion(message).reason, 'declined', name);
  }
});

test('WP-T5 unusable input is refused with a reason and never throws', () => {
  const throwing = { toString() { throw new Error('must not be called'); } };
  for (const input of [null, undefined, 7, {}, throwing]) assert.equal(readWhichPolicyQuestion(input).reason, 'empty');
  assert.equal(readWhichPolicyQuestion('a'.repeat(201)).reason, 'too_long');
  for (const message of ['Which policy covers maternity 2?', 'Which policy covers maternity under \u20b9?', '\u0915\u094c\u0928 policy covers maternity?']) {
    assert.equal(readWhichPolicyQuestion(message).reason, 'bad_character', message);
  }
});

test('WP-T6 the closed lists are consistent and results are frozen', () => {
  const typos = Object.values(WHICH_POLICY_TYPOS).flat();
  assert.equal(new Set(typos).size, typos.length);
  for (const typo of typos) assert.equal(Object.hasOwn(WHICH_POLICY_TYPOS, typo), false, typo);
  for (const [topic, category] of Object.entries(WHICH_POLICY_TOPICS)) assert.ok(FORM_ITEMS.includes(category), topic);
  const messages = [
    ...WHICH_POLICY_COMPARE_ROWS.map(row => row[2]),
    ...WHICH_POLICY_NOT_ROWS.map(row => row[2]),
    ...WHICH_POLICY_ADVERSARIAL_ROWS.map(row => row.message),
  ];
  for (const message of messages) {
    const result = readWhichPolicyQuestion(message);
    assert.ok(WHICH_POLICY_MEMBERS.includes(result.member), message);
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.asks), message);
  }
});

test('WP-T7 fillQuestionForm keeps its reasons for the P01 to P35 rows', () => {
  const counts = new Map();
  for (const [id, , message] of WHICH_POLICY_COMPARE_ROWS) {
    const { reason } = fillQuestionForm(message);
    if (id === 'P06') assert.equal(reason, null, id);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(counts), { unaccounted_word: 33, bank_canonical_incomplete: 1, null: 1 });
});
