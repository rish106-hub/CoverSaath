import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { isNoisyWindow } from '../src/features/insurance-rules/clause-answer.js';

// R28-3: wait lists whose own lead states the wait (rankedPack, insurer-wording-service.js), and the percent key of the repeated-number rule
// (isNoisyWindow, clause-answer.js). Pure: stub deps, synthetic pack text, no database, no model.
const HOUSEHOLD = 'hh-r283';
const HOLDING = 'hold-r283';
const packOf = (versionId, pages) => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_r283' }, version: { versionId },
  documents: [{ documentId: 'doc_r283', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((lines, i) => ({ id: `doc_r283:p${i + 1}:c0`, documentId: 'doc_r283', pageNumber: i + 1, text: lines.join('\n') })),
});
let version = 0;
async function linesOf(pages, question = CATARACT_Q) {
  version += 1;
  const versionId = `ver_r283_${version}`;
  const body = packOf(versionId, pages);
  const wording = createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', versionId) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  return wording.linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, limit: 60, mode: 'ranked' });
}
const CATARACT_Q = 'Is there a waiting period for cataract surgery? How long?';
const JOINT_Q = 'Is there a waiting period for joint replacement surgery?';
const has = (out, ...parts) => out.some(item => parts.every(part => item.line.includes(part)));
const SUB24 = 'i. 24 Months waiting period';
const SUB36 = 'ii. 36 Months waiting period';
const ROWS24 = ['1. Benign ear nose and throat disorders', '2. Tonsil removal', '3. Adenoid removal', '4. Middle ear surgery', '5. Womb removal',
  '6. Benign prostate growth', '7. Gastric or duodenal ulcer', '8. Gout and rheumatism', '9. Cataract and age related eye ailments', '10. Hernia of all types'];

test('R28-3 row 1: a duration sub-heading and its numbered rows become a block that holds the cataract row; a second sub-heading on the page opens its own block', async () => {
  const out = await linesOf([['Expenses for the listed conditions below are not paid until the waiting period is served.', SUB24, ...ROWS24, SUB36, '1. Treatment for joint replacement unless arising from accident']]);
  assert.ok(has(out, `${SUB24} 1. Benign ear`, '9. Cataract and age related eye ailments'), JSON.stringify(out.map(i => i.line)));
  const joint = await linesOf([['Expenses for the listed conditions below are not paid until the waiting period is served.', SUB24, ...ROWS24, SUB36, '1. Treatment for joint replacement unless arising from accident']], JOINT_Q);
  assert.ok(has(joint, `${SUB36} 1. Treatment for joint replacement`), JSON.stringify(joint.map(i => i.line)));
  assert.ok(!has(joint, SUB24, 'joint replacement'), JSON.stringify(joint.map(i => i.line)));
  assert.ok(!has(out, SUB36, 'Cataract'), JSON.stringify(out.map(i => i.line)));
});

test('R28-3 row 2: a last row joined to the next sub-heading on one printed line is read as the row and the sub-heading', async () => {
  const pages = [[SUB24, ...ROWS24, `11. Internal congenital anomalies ${SUB36}`, '1. Treatment for joint replacement unless arising from accident']];
  const out = await linesOf(pages);
  assert.ok(has(out, SUB24, '11. Internal congenital anomalies'), JSON.stringify(out.map(i => i.line)));
  assert.ok(!out.some(item => item.line.startsWith(SUB24) && item.line.includes('36 Months')), JSON.stringify(out.map(i => i.line)));
  const joint = await linesOf(pages, JOINT_Q);
  assert.ok(has(joint, `${SUB36} 1. Treatment for joint replacement`), JSON.stringify(joint.map(i => i.line)));
});

test('R28-3 row 3: a lead-in that prints the duration joins its labelled rows even when every row is long enough to stand alone', async () => {
  const lead = 'A waiting period of 24 months shall apply to the treatment of the following, whether medical or surgical:';
  const row = 'i. Cataract, ii. Hysterectomy for fibroids unless necessitated by malignancy, iii. Knee replacement surgery other than caused by accident.';
  const out = await linesOf([[lead, row]]);
  assert.ok(out.some(item => item.line === `${lead} ${row}`), JSON.stringify(out.map(i => i.line)));
});

test('R28-3 row 4: bullet rows under year sub-headings, with a label printed without a space ("ii.2 Years"), each keep their own wait', async () => {
  const out = await linesOf([['i. 1 Year waiting period', '• Gastric ulcers of any type', '• Hernia of all types and hydrocele', '• Anal fissures and piles ii.2 Years Waiting Period', '• Cataract', '• Benign prostatic hypertrophy']]);
  assert.ok(has(out, 'i. 1 Year waiting period', '• Hernia of all types', '• Anal fissures and piles'), JSON.stringify(out.map(i => i.line)));
  assert.ok(has(out, 'ii.2 Years Waiting Period • Cataract'), JSON.stringify(out.map(i => i.line)));
  assert.ok(!has(out, '1 Year', 'Cataract'), JSON.stringify(out.map(i => i.line)));
});

test('R28-3 row 5: a long list is packed into several blocks of whole rows, each starting with the sub-heading; no row is lost', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => `${i + 1}. Synthetic condition ${'abcdefghijklmnopqrstuvwx'[i]} of the organ system group`);
  const out = await linesOf([[SUB24, ...rows]], 'Is there a waiting period for synthetic condition?');
  const blocks = out.filter(item => item.line.startsWith(`${SUB24} `));
  assert.ok(blocks.length >= 2, JSON.stringify(out.map(i => i.line)));
  for (const block of blocks) assert.ok(block.line.length <= 600, block.line);
  for (const row of rows) assert.ok(blocks.some(block => block.line.includes(row)), row);
});

test('R28-3 stay-out 1: a wait lead followed by a heading opens no block', async () => {
  for (const pages of [
    [['A waiting period of 24 months shall apply to the treatment of the following conditions:', '3. Room Rent Limits', '1. Cataract', '2. Hernia']],
    [[SUB24, '7.2 Room Rent', '1. Cataract', '2. Hernia']],
  ]) {
    const out = await linesOf(pages);
    assert.ok(!has(out, '24 months', 'Cataract') && !has(out, '24 Months', 'Cataract'), JSON.stringify(out.map(i => i.line)));
  }
});

test('R28-3 stay-out 2: a numbered row after an unrelated lead-in does not inherit a wait printed above it', async () => {
  const out = await linesOf([['A waiting period of 24 months applies to the listed conditions of this policy.', 'The following benefits are covered under this section:', '1. Cataract lens cost', '2. Road ambulance']]);
  assert.ok(!has(out, '24 months', 'Cataract lens cost'), JSON.stringify(out.map(i => i.line)));
});

test('R28-3 stay-out 3: a pre-existing disease lead never acts as a listed-condition wait lead (long rows stay alone)', async () => {
  const row = 'i. Diabetes mellitus and its complications needing hospital treatment, ii. Cataract of either eye needing surgery.';
  const ped = await linesOf([['A waiting period of 36 months shall apply to pre-existing diseases declared in the proposal, namely the following:', row]]);
  assert.ok(!has(ped, 'pre-existing diseases', 'Diabetes mellitus'), JSON.stringify(ped.map(i => i.line)));
  // Control: the same shape with specified diseases is joined.
  const specified = await linesOf([['A waiting period of 36 months shall apply to the specified diseases named in the proposal, namely the following:', row]]);
  assert.ok(has(specified, 'specified diseases', 'Diabetes mellitus'), JSON.stringify(specified.map(i => i.line)));
});

test('R28-3 stay-out 4: the block ends before a row that prints its own duration or an unlabelled line; later rows are not joined', async () => {
  const dur = await linesOf([[SUB24, '1. Hernia of all types', '2. Cataract after 36 months of cover', '3. Gout']]);
  assert.ok(has(dur, `${SUB24} 1. Hernia of all types`), JSON.stringify(dur.map(i => i.line)));
  assert.ok(!has(dur, SUB24, 'Cataract') && !has(dur, SUB24, '3. Gout'), JSON.stringify(dur.map(i => i.line)));
  const loose = await linesOf([[SUB24, '1. Hernia of all types', 'Hospital cash column text', '2. Cataract']]);
  assert.ok(!has(loose, SUB24, 'Cataract') && !has(loose, SUB24, 'Hospital cash'), JSON.stringify(loose.map(i => i.line)));
});

test('R28-3 stay-out 5: a sub-heading row with no labelled rows, or a sentence that only names a wait, opens no block', async () => {
  const out = await linesOf([[SUB24, 'Cataract surgery is paid after this wait is served.']]);
  assert.ok(!out.some(item => item.line.startsWith(`${SUB24} `)), JSON.stringify(out.map(i => i.line)));
});

test('R28-3 noisy 1: a "1." label and a "1%" value are not the same number twice; real repeats, tables and list rows stay noisy', () => {
  assert.equal(isNoisyWindow('1. Room, boarding and nursing charges are covered up to 1% of the sum insured per day and ICU up to 2% of the sum insured per day'), false);
  assert.equal(isNoisyWindow('10. Home care treatment is payable up to 10% of the sum insured in a policy year'), false);
  assert.equal(isNoisyWindow('A co-payment of 10% applies and a further 10% applies in zone B hospitals for each claim'), true);
  assert.equal(isNoisyWindow('4. Up to 4 claims are paid in a year with 4 days limit each time'), true);
  assert.equal(isNoisyWindow('3 Kidney failure requiring regular dialysis 29 Cardiomyopathy and other heart disease'), true);
  assert.equal(isNoisyWindow('Up to 20% 20% 30% 30% 40% of sum insured'), true);
});
