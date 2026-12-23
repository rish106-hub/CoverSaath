// Tests for readWhichPolicyQuestion (TPR W6d): the closed reader of "which of my policies covers X".
// They exist to hold the rule that a question which is not a which-policy comparison is never read as one.
// All inputs are invented text.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readWhichPolicyQuestion, fillQuestionForm, WHICH_POLICY_VERSION, WHICH_POLICY_TYPOS, WHICH_POLICY_TOPICS, WHICH_POLICY_MEMBERS, FORM_ITEMS,
} from '../src/features/policy-record/question-form.js';
import {
  isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion, schedulePointerAnswer,
} from '../src/features/insurance-rules/chat-intent.js';
import { isHistoryQuestion, scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { WHICH_POLICY_COMPARE_ROWS, WHICH_POLICY_NOT_ROWS } from './helpers/which-policy-corpus.mjs';
import { WHICH_POLICY_ADVERSARIAL_ROWS } from './helpers/which-policy-adversarial.mjs';
import { WHICH_POLICY_ADVERSARIAL_V2_ROWS } from './helpers/which-policy-adversarial-v2.mjs';
import { WHICH_POLICY_DEV_ROWS } from './helpers/which-policy-dev.mjs';

const adversarialNot = WHICH_POLICY_ADVERSARIAL_ROWS.filter(row => row.label === 'not');
const adversarialCompare = WHICH_POLICY_ADVERSARIAL_ROWS.filter(row => row.label === 'compare');
const adversarialV2Not = WHICH_POLICY_ADVERSARIAL_V2_ROWS.filter(row => row.label === 'not');
const adversarialV2Compare = WHICH_POLICY_ADVERSARIAL_V2_ROWS.filter(row => row.label === 'compare');

test('WP-T1 no fixed or adversarial not-row is read as a which-policy question', () => {
  const rows = [...WHICH_POLICY_NOT_ROWS.map(([id, , message]) => ({ id, message })), ...adversarialNot, ...adversarialV2Not];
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
    ...WHICH_POLICY_ADVERSARIAL_V2_ROWS.map(row => row.message),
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

test('WP-T8 every v2 adversarial not-row is refused with a reason, no asks and no topic', () => {
  assert.equal(adversarialV2Not.length, 157);
  for (const { id, message } of adversarialV2Not) {
    const result = readWhichPolicyQuestion(message);
    assert.notEqual(result.reason, null, id);
    assert.deepEqual(result.asks, [], id);
    assert.equal(result.topic, null, id);
  }
});

test('WP-T9 every v2 adversarial compare-row gives its topic, asks and member', () => {
  assert.equal(adversarialV2Compare.length, 12);
  for (const { id, message, topic, asks, member } of adversarialV2Compare) {
    const result = readWhichPolicyQuestion(message);
    assert.deepEqual(
      { reason: result.reason, topic: result.topic, asks: result.asks, member: result.member },
      { reason: null, topic, asks, member },
      id,
    );
  }
});

test('WP-T10 development set: no not-row is recognised and compare recall holds', () => {
  const refused = [];
  let recognised = 0;
  for (const row of WHICH_POLICY_DEV_ROWS) {
    const result = readWhichPolicyQuestion(row.message);
    if (row.label === 'not') {
      assert.notEqual(result.reason, null, row.id);
      continue;
    }
    if (result.reason === null) {
      recognised += 1;
      assert.deepEqual(result.asks, row.asks, row.id);
    } else {
      refused.push([row.id, result.reason]);
    }
  }
  assert.ok(recognised >= 75, `recognised ${recognised}`);
  // Q033 is design decision 6 (polices is a real word), Q039 is the digit gate, Q043 would need a one-row tail.
  assert.deepEqual(refused, [['Q033', 'not_which_policy'], ['Q039', 'bad_character'], ['Q043', 'shape']]);
});

test('WP-T11 the reader version is which-policy/v2', () => {
  assert.equal(WHICH_POLICY_VERSION, 'which-policy/v2');
});

test('WP-T12 the new shapes still lose to every decline that accepts them', () => {
  const declines = [
    ['product advice', text => scopeDecline(text) === 'product_advice', 'Maternity - which policy should I buy?'],
    ['registry id', isRegistryIdQuestion, 'Which policy number covers maternity, among the ones I hold?'],
    ['registry id', isRegistryIdQuestion, 'UIN of the policy which covers maternity mere dono mein se'],
    ['medical advice', text => scopeDecline(text) === 'medical_advice', 'Which medicine should I take after cataract surgery, among the ones I hold?'],
    ['claim decision', isClaimDecisionQuestion, 'Which of my covers will settle my cataract claim?'],
    ['product advice', text => scopeDecline(text) === 'product_advice', 'Cataract surgery: which insurer should I buy?'],
    ['history', isHistoryQuestion, 'What did I ask earlier about maternity - which of my policies?'],
    ['identity', isIdentityQuestion, 'Which policy do I have for maternity mere dono mein se?'],
  ];
  for (const [name, accepts, message] of declines) {
    assert.ok(accepts(message), `${name}: the decline accepts the input`);
    assert.equal(readWhichPolicyQuestion(message).reason, 'declined', message);
  }
});

test('WP-T13 household member words in the new shapes give the right member', () => {
  const rows = [
    ['kaun si policy mein sasu maa ka cataract cover hai meri', 'in_law'],
    ['Mere bete ki appendix surgery kisme cover hai, dono policy mein se?', 'son'],
    // "Beta ko" is an address word, not a named member, so the member stays unspecified.
    ['Beta ko typhoid hai, kaunsi policy cover karegi?', 'unspecified'],
  ];
  for (const [message, member] of rows) {
    const result = readWhichPolicyQuestion(message);
    assert.equal(result.reason, null, message);
    assert.equal(result.member, member, message);
  }
});
