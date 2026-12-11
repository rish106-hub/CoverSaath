import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { insurerWindowBlocked } from '../src/backend/services/policy-evidence-service.js';

// R29-1: two recall causes of ranked insurer windows. (1) The insurer role printed as a slash pair ("the policy holder/insured person shall") is
// masked like the single role, in ranked windows only (insurerWindowBlocked scheduleRefs). (2) A "List of" table that prints its caption again
// under the lead-in, and prints two numbered items per line, is still read as one list. Pure: stub deps, synthetic pack text, no database, no model.
const HOUSEHOLD = 'hh-r291';
const HOLDING = 'hold-r291';
const packOf = (versionId, pages) => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_r291' }, version: { versionId },
  documents: [{ documentId: 'doc_r291', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((lines, i) => ({ id: `doc_r291:p${i + 1}:c0`, documentId: 'doc_r291', pageNumber: i + 1, text: lines.join('\n') })),
});
let version = 0;
async function linesOf(pages, question, mode = 'ranked') {
  version += 1;
  const versionId = `ver_r291_${version}`;
  const body = packOf(versionId, pages);
  const wording = createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', versionId) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  return wording.linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, limit: 60, mode });
}
const has = (out, ...parts) => out.some(item => parts.every(part => item.line.includes(part)));
const show = out => JSON.stringify(out.map(item => item.line));

const PAIR_RULE = 'i. If the insured person is admitted in a hospital room where the room category opted is higher than the eligible category, then the policy holder/insured person shall bear 10% of the admissible claim amount.';
const PAIR_SPACED = 'Before availing the cashless service, the Policyholder / Insured Person is required to check the latest list of network hospitals on the website.';

test('R29-1 row 1: a slash-pair role followed by a rule verb is masked in ranked windows (both spellings)', () => {
  assert.equal(insurerWindowBlocked(PAIR_RULE, { scheduleRefs: true }), false);
  assert.equal(insurerWindowBlocked(PAIR_SPACED, { scheduleRefs: true }), false);
});

test('R29-1 row 2: every other caller keeps the old block (no scheduleRefs option)', () => {
  assert.equal(insurerWindowBlocked(PAIR_RULE), true);
  assert.equal(insurerWindowBlocked(PAIR_SPACED), true);
});

test('R29-1 row 3: a slash pair that is a label, or has a value near it, still blocks in ranked windows', () => {
  const mustBlock = [
    'Policy holder / Insured Person: Asha Verma, age 41, holding the base plan of the product',
    'Policyholder / Insured Person name and address as printed in the proposal form of the policy',
    'Name of the Policyholder / Insured Person shall be printed on the health card issued by the company',
    'then the Policyholder / Insured Person shall pay 1234 5678 to the account of the company within seven days',
    'then the policy holder/insured person shall bear 10% of the claim as agreed with Mr Kapoor at the branch office',
    'then the Policyholder / Insured Person shall bear 10% of the claim as agreed by Asha Verma at the time of proposal',
    'then the Policyholder / Insured Person shall bear 10%. Policy holder: Asha Verma',
  ];
  for (const line of mustBlock) assert.equal(insurerWindowBlocked(line, { scheduleRefs: true }), true, line);
});

test('R29-1 row 4: a ranked room-rent question now reaches the slash-pair rule line; the floor path is unchanged', async () => {
  const page = ['Room rent and room category', PAIR_RULE, 'The premium is payable in advance for the whole policy year as agreed in the proposal.'];
  const ranked = await linesOf([page], 'Is there a limit on room rent? How much per day? roomrent boarding nursing');
  assert.ok(has(ranked, 'policy holder/insured person shall bear 10%'), show(ranked));
  const floor = await linesOf([page], 'room category higher eligible bear admissible', 'floor');
  assert.ok(!has(floor, 'policy holder/insured person'), show(floor));
});

const LEAD = 'e) List of specific diseases/ procedures/ surgeries/ treatments is as below:';
const CAPTION = 'List of specific diseases/ procedures/ surgeries/ treatments';
const CATARACT_Q = 'Is there a waiting period for cataract surgery? How long?';

test('R29-1 row 5: a repeated caption and two numbered items per line keep one "List of" list; its block holds the cataract row', async () => {
  const out = await linesOf([[LEAD, CAPTION, '1. Any type gastrointestinal ulcers 2. Cataracts', '3. Any type of fistula 4. Macular degeneration', '5. Benign prostatic hypertrophy 6. Hernia of all types']], CATARACT_Q);
  assert.ok(has(out, LEAD, '2. Cataracts', '3. Any type of fistula'), show(out));
});

test('R29-1 row 6: an unlabelled line with a word the lead does not hold is not a caption, so the list closes as before', async () => {
  const out = await linesOf([[LEAD, 'Treatment of these conditions taken at home on medical advice', '1. Any type gastrointestinal ulcers 2. Cataracts', '3. Any type of fistula 4. Macular degeneration']], CATARACT_Q);
  assert.ok(!has(out, LEAD, 'Cataracts'), show(out));
});

test('R29-1 row 7: a number that does not count on from the last inline label still ends the list', async () => {
  const out = await linesOf([[LEAD, CAPTION, '1. Any type gastrointestinal ulcers 2. Cataracts', '5. Thirty day waiting period applies to every illness from the start date']], CATARACT_Q);
  assert.ok(has(out, LEAD, '2. Cataracts'), show(out));
  assert.ok(!has(out, LEAD, 'Thirty day waiting period'), show(out));
});

test('R29-1 row 8: a slash-pair row unblocked under an add-on list lead keeps its conditional (add-on) mark', async () => {
  const page = ['The Company offers following Add on Covers:', '1. Room upgrade cover: on payment of extra premium the policy holder/insured person may choose a room category higher than the eligible category.', '2. Hospital cash cover: a daily allowance is paid for each day of admission beyond three days.'];
  const out = await linesOf([page], 'Can I choose a room category higher than the eligible category?');
  const row = out.find(item => item.line.includes('policy holder/insured person may choose'));
  assert.ok(row, show(out));
  assert.equal(row.conditional, true, JSON.stringify(row));
});
