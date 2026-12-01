// Unit test for strictMemoryIntent, the whole-question matcher that gates the S4 helpline and "who is covered" shortcut (ADR 0046).
// It exists because the loose memoryIntent accepts a trigger word anywhere; the strict gate must reject every treatment, hospital, TPA
// and personal-data question that merely reuses those words.
import test from 'node:test';
import assert from 'node:assert/strict';
import { strictMemoryIntent } from '../src/features/household-memory/select.js';

const CONTACT = ['What is the claims helpline number?', 'Claim kaise karun? Helpline number kya hai?', 'Claim ke liye insurer ko kahan call karna hai? Helpline kya hai?',
  "What is the insurer's helpline number?", 'What is the insurer’s helpline number?', 'Insurer ka number batao'];
const COVERED = ['Who is covered under my policy?', 'Policy mein kaun kaun cover hai?', 'Which family members are insured on this policy?', 'Who all are insured?',
  'Claim kaise karun? Who is covered under my policy?'];
// Check 4 rows (base answer kept) and check 9 rows (whole-question gate).
const MUST_BE_NULL = ['What is my phone number?', 'Should I call a doctor?', "What is the nominee's phone number?", 'Ambulance ka number kya hai?', 'Doctor ko call karun?',
  'Renewal waiting period kya hai?', 'Is my mother covered for cataract?', 'Nominee name change process kya hai?', 'Are football injuries excluded?',
  'Who is covered for cataract?', 'Who is covered under maternity?', 'who all are covered for maternity', 'Which members have PED?', 'Kis kis ko cover hai diabetes mein?',
  'kaun kaun cover hai knee surgery mein', 'hospital helpline kya hai', 'Network hospital ka helpline number kya hai?', 'TPA helpline number kya hai?',
  'grievance against hospital kaise karun', 'Should I go to hospital? helpline kya hai', 'Claim file karne ka process kya hai aur insurer ka helpline number kya hai?',
  'Claim kaise karun?', '', 'Number do'];

for (const question of CONTACT) test(`strictMemoryIntent contact: ${question}`, () => assert.equal(strictMemoryIntent(question), 'contact'));
for (const question of COVERED) test(`strictMemoryIntent covered: ${question}`, () => assert.equal(strictMemoryIntent(question), 'covered'));
for (const question of MUST_BE_NULL) test(`strictMemoryIntent null: ${question || '(empty)'}`, () => assert.equal(strictMemoryIntent(question), null));
test('strictMemoryIntent: null and undefined input are null', () => { assert.equal(strictMemoryIntent(null), null); assert.equal(strictMemoryIntent(undefined), null); });
