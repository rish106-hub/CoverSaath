import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';

// #513 R4-A: in ranked mode a window under a clause heading that names the question's topic term (its rarest query term), and that holds the
// term itself, gets a fixed boost. Without it, short definition rows ("Herbal Practitioner means ...") outrank the benefit sentence under
// "4.2. Herbal Treatment", and the model never sees the cover line. Synthetic pack text only (no insurer wording), pure stubs.

const HOUSEHOLD = 'hh-r4a';
const VERSION = 'ver_r4a_1';
// Unrelated sentences so term document frequencies are not degenerate. They are page 1, so no test heading's scope runs over them.
const FILLER = [
  'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
  'Dental treatment is excluded unless it follows an accident that needs surgery.',
  'The insurer reviews each proposal and may ask for a medical examination first.',
  'Maternity expenses are payable after a waiting period stated in the wording.',
  'Organ donor expenses are covered when the recipient is an insured person.',
  'Domiciliary treatment is covered when the patient cannot be moved to a hospital.',
  'Network hospital lists are updated every quarter on the website.',
  'A hospital stay of less than a day is paid only for listed procedures.',
  'Physiotherapy treatment is paid when a doctor prescribes it after surgery.',
  'Treatment abroad is not covered by this policy.',
  // More unrelated lines, so a rare topic term has the weight it has in a real pack of a few hundred windows.
  ...Array.from({ length: 40 }, (_, i) => `Note ${i + 1}: the ${['eye', 'ear', 'skin', 'bone', 'lung'][i % 5]} cover limit applies once per policy year for item ${i + 1}.`),
];
const packOf = pages => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_r4a', productName: 'my Zeta Secure' }, version: { versionId: VERSION },
  documents: [{ documentId: 'doc_r4a', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((text, i) => ({ id: `doc_r4a:p${i + 1}:c0`, documentId: 'doc_r4a', pageNumber: i + 1, text })),
});
const ask = (pages, question, limit) => {
  const body = packOf([FILLER.join('\n'), ...pages]);
  return createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId: VERSION }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  }).linesFor({ householdId: HOUSEHOLD, holdingIds: ['hold-1'], question, limit, mode: 'ranked' });
};
const QUESTION = 'Is herbal treatment in a hospital covered?';
const DEFINITIONS = [
  '2. Definitions',
  'Herbal Practitioner means a person registered under the herbal system.',
  'Herbal Day Care Centre means a centre registered for the herbal system.',
].join('\n');
const BENEFIT_LINE = 'We will pay the medical expenses for inpatient care under the herbal system of medicine up to the sum insured in each policy year.';

test('the benefit line under a heading that names the topic outranks definition rows', async () => {
  const page = `4.2. Herbal Treatment\n${BENEFIT_LINE}`;
  const out = await ask([DEFINITIONS, page], QUESTION, 2);
  const hit = out.find(line => line.line === BENEFIT_LINE);
  assert.ok(hit, JSON.stringify(out.map(line => line.line)));
  assert.equal(hit.page, 3);
  assert.ok(page.includes(hit.line), 'the sent line is still an exact substring of the pack');
});

test('a line under the topic heading that does not itself name the topic gets no boost', async () => {
  const claims = 'Claims must be sent within thirty days of discharge with the final bill.';
  const out = await ask([DEFINITIONS, `4.2. Herbal Treatment\n${claims}`], QUESTION, 2);
  assert.ok(!out.some(line => line.line === claims), JSON.stringify(out.map(line => line.line)));
});

test('a one-term question gets no heading boost: a base-plan row keeps its place above an optional cover section', async () => {
  const base = [
    'The Company shall indemnify the following expenses:',
    'a. Bedcharge, boarding and nursing as provided by the hospital.',
  ].join('\n');
  const optional = [
    '13. Modification of Bedcharge',
    'This option changes the bedcharge category from a single private room to a shared room for every insured person under the plan when chosen at proposal and shown in the schedule.',
  ].join('\n');
  const out = await ask([base, optional], 'bedcharge', 1);
  assert.equal(out[0]?.line, 'a. Bedcharge, boarding and nursing as provided by the hospital.', JSON.stringify(out.map(line => line.line)));
});
