// EB-B3 (#848): unit rows U1-U9 for the pure bundle-fallback module (topic reader, topic-equality rule, pinned reason text).
// Why: the code-built Depends shown when the model says unknown must only use lines whose code topic equals the question's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { BUNDLE_UNKNOWN_REASON, BUNDLE_UNKNOWN_REASON_VERDICT, codeTopicOf, sameCodeTopic } from '../src/features/insurance-rules/bundle-fallback.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CATARACT_LINE = 'Cataract: a waiting period of 24 months applies to cataract surgery.';

test('U1 codeTopicOf reads waiting_specific for a cataract waiting-period question', () => {
  assert.deepEqual(codeTopicOf('What is the waiting period for cataract?'), ['waiting_specific']);
});

test('U2 codeTopicOf reads no topic for a dental question', () => {
  assert.deepEqual(codeTopicOf('Is dental treatment covered?'), []);
});

test('U3 same topic line and question match', () => {
  assert.equal(sameCodeTopic(CATARACT_LINE, 'Is cataract covered?'), true);
});

test('U4 a room rent line does not match a cataract question', () => {
  assert.equal(sameCodeTopic('Room rent is limited to 1% of the sum insured per day.', 'Is cataract covered?'), false);
});

test('U5 a line with no code topic never matches', () => {
  assert.equal(sameCodeTopic('The Company shall indemnify the Medical Expenses incurred by the Insured Person.', 'Is cataract covered?'), false);
});

test('U6 a question with no code topic never matches', () => {
  assert.equal(sameCodeTopic(CATARACT_LINE, 'Is dental treatment covered?'), false);
});

test('U7 a line whose keys are a superset of the question keys does not match', () => {
  assert.equal(sameCodeTopic('Cataract treatment is excluded during the first 24 months waiting period.', 'Is cataract covered?'), false);
});

test('U8 reason text carries no negation word and names what settles it', () => {
  const negation = /\b(?:not|no|never|excluded?|exclusion|cannot|can't|nahi)\b/i;
  for (const reason of [BUNDLE_UNKNOWN_REASON, BUNDLE_UNKNOWN_REASON_VERDICT]) {
    assert.doesNotMatch(reason, negation);
    assert.ok(reason.includes('What settles it:'));
  }
});

test('U9 both reason constants are marked FOR LEGAL REVIEW in source', () => {
  const source = readFileSync(join(HERE, '../src/features/insurance-rules/bundle-fallback.js'), 'utf8').split('\n');
  for (const name of ['BUNDLE_UNKNOWN_REASON', 'BUNDLE_UNKNOWN_REASON_VERDICT']) {
    const line = source.find(row => row.startsWith(`export const ${name} =`));
    assert.ok(line, `${name} line found`);
    assert.ok(line.includes('FOR LEGAL REVIEW'), `${name} line marked`);
  }
});
