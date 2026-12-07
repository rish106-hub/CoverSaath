// #513 R4 P1: insurer wording "In- patient Hospitalization Treatment" was masked as a person
// ("In- patient: {{PERSON_1}}"), because the bare "patient" label only skipped in/out/day plus ONE
// hyphen or space. Treatment phrases with up to two hyphens or spaces must stay readable, and a
// real name after "patient" must still be masked, including after words that merely end in
// "in", "out" or "day" ("Main", "Within", "Holiday"). All names are synthetic.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gateTextForHousehold, sanitizeEvidenceTextForStorage } from '../src/features/ai-analysis/privacy-evidence-gate.js';

const storage = text => sanitizeEvidenceTextForStorage(text, { knownIdentifiers: [] }).text;
const chat = async text => (await gateTextForHousehold(text, { householdId: 'hh-synthetic', loadKnownIdentifiers: async () => [] })).gated.text;

const TREATMENT_PHRASES = [
  'In- patient Hospitalization Treatment',
  'In -patient Hospitalization Treatment',
  'In-patient Hospitalization Treatment',
  'In patient Hospitalization Treatment',
  'In - Patient Care Benefit',
  'IN- PATIENT Treatment',
  'In-\npatient Hospitalization Treatment',
  'Out- patient Treatment Expenses',
  'Out -Patient Department Treatment',
  'Day- Patient Care Treatment',
  'Day -patient Care Treatment',
  'Day-patient care',
];

const PERSON_PHRASES = [
  ['Patient Ravi Kumar was admitted.', 'Ravi Kumar'],
  ['Patient: Ravi Kumar', 'Ravi Kumar'],
  ['Mr. Patient Kumar', 'Patient Kumar'],
  ['Name of patient Meera Testcase', 'Meera Testcase'],
  ['the patient Ravi Kumar consulted', 'Ravi Kumar'],
  ['Day care patient Ravi Kumar', 'Ravi Kumar'],
  ['Main patient Ravi Kumar', 'Ravi Kumar'],
  ['Begin patient Ravi Kumar', 'Ravi Kumar'],
  ['Within patient Asha Example', 'Asha Example'],
  ['Holiday patient Asha Example', 'Asha Example'],
];

for (const phrase of TREATMENT_PHRASES) {
  test(`treatment phrase stays readable: ${JSON.stringify(phrase)}`, async () => {
    assert.equal(storage(phrase), phrase);
    assert.equal(await chat(phrase), phrase);
  });
}

for (const [phrase, name] of PERSON_PHRASES) {
  test(`name after "patient" is still masked: ${JSON.stringify(phrase)}`, async () => {
    const stored = storage(phrase);
    assert.ok(!stored.includes(name), stored);
    assert.match(stored, /<NAME_\d+>/);
    const sent = await chat(phrase);
    assert.ok(!sent.includes(name), sent);
    assert.match(sent, /\{\{PERSON_\d+\}\}/);
  });
}

test('the treatment phrase inside a longer clause keeps its words', async () => {
  const clause = 'We will pay the Medical Expenses for In- patient Hospitalization Treatment under AYUSH.';
  assert.equal(storage(clause), clause);
  assert.equal(await chat(clause), clause);
});
