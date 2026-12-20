// Proves the privacy gate reads "<ID label> is|was <value>" as "label: value" in every gate entry (storage and chat history).
// Why: chat history went through gateTextForHousehold without the copula join that only the chat strip applied, so
// "my policy number is 2856203012345600000" reached the model in later turns (F3 audit). All values are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { stripIdentifiers } from '../src/features/insurance-rules/identifier-strip.js';
import { gateTextForHousehold, sanitizeEvidenceForModel, sanitizeEvidenceTextForStorage } from '../src/features/ai-analysis/privacy-evidence-gate.js';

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
  ['membership id is SYNM00099345', 'SYNM00099345'],
  ['client id is CL55667788', 'CL55667788'],
  ['ip number is IP99887766', 'IP99887766'],
  ['account number is 001122334455', '001122334455'],
  ['bank account number was 001122334466', '001122334466'],
  ['employee id is EMP778899', 'EMP778899'],
  ['mera policy number hai 4455667788', '4455667788'],
  ['policy number hai 1122334455', '1122334455'],
  ['policy no is\n55443322110', '55443322110'],
  ['registration number is RG20261234', 'RG20261234'],
];

const KEEP_ROWS = [
  'claim no is required within 30 days',
  'policy number is printed on the schedule',
  'bill no is mandatory for reimbursement',
  'the waiting period is 24 months',
  'co-payment is 10% for members above 60',
  'account number is required for reimbursement',
  'ip number is printed on the discharge summary',
  'registration number is shown on the hospital bill',
  'policy number hai kya mere card pe?',
  'bank account details are needed for NEFT',
  'employee id is not needed for group cover',
  'IRDAI Registration No. is 146',
];

const gateChatHistory = text => gateTextForHousehold(text, { householdId: 'h-syn', loadKnownIdentifiers: async () => [] });
const gateStorage = text => sanitizeEvidenceTextForStorage(text, { knownIdentifiers: [] });
const textOf = result => (result.gated ?? result).text;

test('gate version is v17', async () => {
  const { PRIVACY_EVIDENCE_GATE_VERSION } = await import('../src/features/ai-analysis/privacy-evidence-gate.js');
  assert.equal(PRIVACY_EVIDENCE_GATE_VERSION, 'knowvia-privacy-evidence-v17');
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

// Model entry needs the full evidence envelope; shape copied from privacy-gate-r4.test.mjs.
const policy = () => ({ dataClass: 'CONFIDENTIAL', modelExtraction: { allowed: true }, registryVersion: 'policy-parameters/v1' });
const modelInput = text => ({
  context: { caseId: 'case-copula', subjectId: 'subject-copula', purpose: 'Extract requested policy facts.', requestedFields: ['d.room_rent_limit'] },
  sources: [{ id: 'page-r4', version: 'v1', page: 1, text, status: 'known' }],
  upstream: [],
});
const modelText = text => sanitizeEvidenceForModel(modelInput(text), { resolveParameterPolicy: policy }).input.sources[0].text;

for (const [input, value] of MASK_ROWS) {
  test(`model entry masks: ${input}`, () => {
    const output = modelText(input);
    assert.ok(!output.includes(value), `value leaked: ${output}`);
  });
}

const STRIP_ROWS = [
  ['my TPA card no is SYNT00012345, is cataract covered?', 'is cataract covered?'],
  ['bill no is SYNB20261234 is it payable?', 'is it payable?'],
  ['mrn is 77881234 is icu covered', 'is icu covered'],
  ['my ration card is MH-2026-778899, is dialysis covered?', 'is dialysis covered?'],
  ['account number is 001122334455 is maternity covered', 'is maternity covered'],
  ['policy number hai 1122334455 kya cataract covered hai', 'kya cataract covered hai'],
];
for (const [input, expected] of STRIP_ROWS) {
  test(`chat strip removes label residue: ${input}`, () => {
    assert.equal(stripIdentifiers(input).question, expected);
  });
}
