// Proves the privacy gate reads "<ID label> is|was <value>" as "label: value" in every gate entry (storage and chat history).
// Why: chat history went through gateTextForHousehold without the copula join that only the chat strip applied, so
// "my policy number is 2856203012345600000" reached the model in later turns (F3 audit). All values are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gateTextForHousehold, sanitizeEvidenceTextForStorage } from '../src/features/ai-analysis/privacy-evidence-gate.js';

const MASK_ROWS = [
  ['my policy number is 2856203012345600000', '2856203012345600000'],
  ['my dob was 03/04/1985', '03/04/1985'],
  ['my member id is SYNM00012345', 'SYNM00012345'],
  ['my claim no is CLM2026123456', 'CLM2026123456'],
  ['my UHID is MH12345678, is cataract covered?', 'MH12345678'],
  ['my mrn is 77881234', '77881234'],
  ['my TPA card no is SYNT00012345', 'SYNT00012345'],
  ['my ration card is MH-2026-778899', 'MH-2026-778899'],
  ['bill no is SYNB20261234', 'SYNB20261234'],
];

const KEEP_ROWS = [
  'claim no is required within 30 days',
  'policy number is printed on the schedule',
  'bill no is mandatory for reimbursement',
  'the waiting period is 24 months',
  'co-payment is 10% for members above 60',
];

const gateChatHistory = text => gateTextForHousehold(text, { householdId: 'h-syn', loadKnownIdentifiers: async () => [] });
const gateStorage = text => sanitizeEvidenceTextForStorage(text, { knownIdentifiers: [] });
const textOf = result => (result.gated ?? result).text;

test('gate version is v15', async () => {
  const { PRIVACY_EVIDENCE_GATE_VERSION } = await import('../src/features/ai-analysis/privacy-evidence-gate.js');
  assert.equal(PRIVACY_EVIDENCE_GATE_VERSION, 'knowvia-privacy-evidence-v15');
});

for (const [input, value] of MASK_ROWS) {
  test(`chat-history gate masks: ${input}`, async () => {
    const output = textOf(await gateChatHistory(input));
    assert.ok(!output.includes(value), `value leaked: ${output}`);
  });
  test(`storage gate masks: ${input}`, () => {
    const output = textOf(gateStorage(input));
    assert.ok(!output.includes(value), `value leaked: ${output}`);
  });
}

for (const input of KEEP_ROWS) {
  test(`storage gate keeps policy wording: ${input}`, () => {
    assert.equal(textOf(gateStorage(input)), input);
  });
}
