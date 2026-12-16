// Tests for the ask-first case checklist: kind classification, known-fact skipping, question limits and the #687 clarifications shape.
// The #687 validator is not on main yet, so a local copy of its rules is used here.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CASE_KINDS,
  CLARIFY_INTRO,
  buildClarifications,
  classifyCaseKind,
} from '../src/features/insurance-rules/case-checklist.js';

const FORBIDDEN = /policy\s*(?:no|number)|member\s*id|\buin\b|aadhaar|aadhar|\bpan\b|phone\s*number|mobile\s*number|email\s*address|bank\s*(?:account|details)|\botp\b|full\s*name/i;

const hasExactKeys = (value, keys) => {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && [...keys].sort().every((key, index) => key === actual[index]);
};
const shortText = (value, max) => typeof value === 'string' && value.length >= 1 && value.length <= max && !FORBIDDEN.test(value);

function assertValidClarifications(result) {
  assert.ok(hasExactKeys(result, ['intro', 'questions']));
  assert.ok(shortText(result.intro, 140) && !/\d/.test(result.intro));
  assert.ok(Array.isArray(result.questions) && result.questions.length >= 1 && result.questions.length <= 3);
  result.questions.forEach((question, index) => {
    assert.ok(hasExactKeys(question, ['id', 'header', 'prompt', 'multiSelect', 'options']));
    assert.equal(question.id, `q${index + 1}`);
    assert.ok(shortText(question.header, 24));
    assert.ok(shortText(question.prompt, 140));
    assert.equal(typeof question.multiSelect, 'boolean');
    assert.ok(Array.isArray(question.options) && question.options.length >= 2 && question.options.length <= 4);
    for (const entry of question.options) {
      assert.ok(hasExactKeys(entry, ['label', 'description']));
      assert.ok(shortText(entry.label, 48));
      assert.ok(shortText(entry.description, 90));
    }
  });
}

const membersOf = count => Array.from({ length: count }, (_, index) => ({ relationLabel: ['Self', 'Spouse', 'Father', 'Mother'][index] }));
const idsOf = result => (result ? result.questions.map(question => question.header) : []);

test('classifyCaseKind maps case messages to kinds', () => {
  const rows = [
    ['papa ko heart attack aaya', 'emergency'],
    ['accident hua, surgery chahiye', 'emergency'],
    ['maa ka motiyabind operation next week', 'surgery_or_admission'],
    ['knee replacement covered?', 'surgery_or_admission'],
    ['biwi pregnant hai delivery covered', 'maternity'],
    ['c-section cost', 'maternity'],
    ['blood test covered?', 'opd_or_tests'],
    ['mri scan claim', 'opd_or_tests'],
    ['dad has cholesterol, covered?', 'chronic_condition'],
    ['mum has diabetes is it ok', 'chronic_condition'],
    ['what is my sum insured', 'other'],
  ];
  for (const [message, kind] of rows) assert.equal(classifyCaseKind(message), kind, message);
});

test('facts stated in the message are not asked again', () => {
  const result = buildClarifications({ message: 'planned surgery next week, admitted 2 days', members: membersOf(4) });
  const headers = idsOf(result);
  assert.ok(!headers.includes('Planned or emergency'));
  assert.ok(!headers.includes('Hospital stay'));
});

test('caller known facts drop their questions', () => {
  const result = buildClarifications({ message: 'knee replacement covered?', members: membersOf(4), known: { member: true, onset: true } });
  const headers = idsOf(result);
  assert.ok(!headers.includes('Who is it for'));
  assert.ok(!headers.includes('When it started'));
});

test('member question depends on household size', () => {
  const single = buildClarifications({ message: 'knee replacement covered?', members: membersOf(1) });
  assert.ok(!idsOf(single).includes('Who is it for'));
  const family = buildClarifications({ message: 'knee replacement covered?', members: membersOf(4) });
  const memberQuestion = family.questions.find(question => question.header === 'Who is it for');
  assert.equal(memberQuestion.options.length, 4);
  assert.equal(memberQuestion.options.at(-1).label, 'Someone else');
});

test('surgery with four members and nothing known asks member, onset, stay', () => {
  const result = buildClarifications({ message: 'knee replacement covered?', members: membersOf(4) });
  assert.equal(result.questions.length, 3);
  assert.deepEqual(idsOf(result), ['Who is it for', 'When it started', 'Hospital stay']);
});

test('other kind and fully known cases return null', () => {
  assert.equal(buildClarifications({ message: 'what is my sum insured', members: membersOf(4) }), null);
  assert.equal(
    buildClarifications({
      message: 'knee replacement covered?',
      members: membersOf(4),
      known: { member: true, onset: true, stay: true, urgency: true, network: true },
    }),
    null,
  );
});

test('every kind and household size gives null or a valid shape', () => {
  const samples = {
    maternity: 'biwi pregnant hai delivery covered',
    emergency: 'papa ko heart attack aaya',
    surgery_or_admission: 'knee replacement covered?',
    opd_or_tests: 'mri scan claim',
    chronic_condition: 'mum has diabetes is it ok',
    other: 'what is my sum insured',
  };
  for (const { kind } of CASE_KINDS) {
    assert.ok(samples[kind], `sample for ${kind}`);
    assert.equal(classifyCaseKind(samples[kind]), kind);
    for (const count of [0, 1, 4]) {
      const result = buildClarifications({ message: samples[kind], members: membersOf(count) });
      if (result !== null) assertValidClarifications(result);
    }
  }
});

test('intro has no digit', () => {
  assert.ok(!/\d/.test(CLARIFY_INTRO));
});
