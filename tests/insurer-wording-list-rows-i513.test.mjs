import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';

// I513-Q03 / E11-q06: list-row windowing in the ranked pack structure pass (insurer-wording-service.js rankedPack).
// (1) A short "List of ...:" lead-in opens a list, and its numbered rows that continue the list's own numbering are rows, not headings, so
//     "9. Cataracts," is read inside one block window with its lead.
// (2) In an add-on list, an in-sequence numbered title row ("2. Unlimited Restore (Add on):") no longer closes the list, and the unlabelled line it
//     wraps to stays in the list, so the later rows keep their addOn flag.
// Stay-out rows: other short colon lines, numbers out of sequence, siblings of a numbered lead-in, other pages, non-add-on lists.
// Pure: stub deps, synthetic pack text, no database, no model.

const HOUSEHOLD = 'hh-i513';
const HOLDING = 'hold-i513';
const packOf = (versionId, pages) => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_i513' }, version: { versionId },
  documents: [{ documentId: 'doc_i513', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((lines, i) => ({ id: `doc_i513:p${i + 1}:c0`, documentId: 'doc_i513', pageNumber: i + 1, text: lines.join('\n') })),
});
let version = 0;
// Each call gets its own version id, so the per-pack rank cache never serves another case's windows.
async function linesOf(pages, question, mode = 'ranked') {
  version += 1;
  const versionId = `ver_i513_${version}`;
  const body = packOf(versionId, pages);
  const wording = createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', versionId) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  return wording.linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, rawQuestion: question, limit: 20, ...(mode === 'ranked' ? { mode } : {}) });
}

const WAIT_LEAD = 'a. Expenses related to the treatment of the listed conditions shall be excluded until the expiry of 24 months of continuous coverage.';
const LIST_ROWS = ['1. Any types of gastric or duodenal ulcers', '2. Benign prostatic hypertrophy', '3. All types of sinuses', '4. Hemorrhoids', '5. Endometriosis', '6. Cataracts,', '7. Hernia of all types and Hydrocele'];
const CATARACT_Q = 'Is there a waiting period for cataract surgery? How long?';

test('I513-Q03 row 1: a short "List of" lead-in and its numbered rows become one block window that holds the cataract row', async () => {
  const out = await linesOf([['2. Specified disease/procedure waiting period - Code- Excl02', WAIT_LEAD, 'b. List of specific diseases/procedures:', ...LIST_ROWS]], CATARACT_Q);
  const block = out.find(item => item.line.includes('6. Cataracts,'));
  assert.ok(block, JSON.stringify(out));
  assert.ok(block.line.startsWith('b. List of specific diseases/procedures: 1. Any types'), block.line);
  assert.ok(block.line.includes('7. Hernia of all types and Hydrocele'), block.line);
  assert.equal(block.page, 1);
  assert.notEqual(block.conditional, true);
  assert.notEqual(block.addOn, true);
});

test('I513-Q03 row 2: the same list with an unlabelled "List of" lead and a ")" label lead is still read', async () => {
  for (const lead of ['List of specified diseases and procedures:', 'f) List of specific diseases / procedures:']) {
    const out = await linesOf([[WAIT_LEAD, lead, ...LIST_ROWS]], CATARACT_Q);
    assert.ok(out.some(item => item.line.includes('6. Cataracts,') && item.line.includes(lead)), `${lead}: ${JSON.stringify(out)}`);
  }
});

test('I513-Q03 stay-out 1: other short colon lines never open a block (critical illness lists, notes, footers, districts)', async () => {
  const cases = [
    ['The following are excluded:', '1. Transient ischemic attacks', '2. Cataracts,'],
    ['Notes:', '1. Hernia', '2. Cataracts,'],
    ['Health Policy Retail Product UIN:', '1. Hernia', '2. Cataracts,'],
    ['Districts of the north zone:', '1. Hernia', '2. Cataracts,'],
  ];
  for (const lines of cases) {
    const out = await linesOf([[WAIT_LEAD, ...lines]], CATARACT_Q);
    assert.ok(!out.some(item => item.line.includes(lines[0]) && item.line.includes('Cataracts')), `${lines[0]}: ${JSON.stringify(out)}`);
  }
});

test('I513-Q03 stay-out 2: a "List of" lead with a number or more than twelve words, or no colon, opens no block', async () => {
  for (const lead of ['List of 12 specific diseases/procedures:', 'List of the specific diseases and procedures that are named in this policy section:', 'List of specific diseases/procedures']) {
    const out = await linesOf([[WAIT_LEAD, lead, ...LIST_ROWS]], CATARACT_Q);
    assert.ok(!out.some(item => item.line.includes('List of') && item.line.includes('6. Cataracts,')), `${lead}: ${JSON.stringify(out)}`);
  }
});

test('I513-Q03 stay-out 3: a numbered heading out of the list sequence closes the list and is never joined to it', async () => {
  const out = await linesOf([['b. List of specific diseases/procedures:', '1. Hernia of all types', '2. Cataracts,', '5. Thirty day waiting period - Code- Excl03', 'Expenses related to the treatment of any illness within 30 days from the first policy commencement date shall be excluded.']], CATARACT_Q);
  const block = out.find(item => item.line.includes('2. Cataracts,'));
  assert.ok(block, JSON.stringify(out));
  assert.ok(!block.line.includes('Thirty day'), block.line);
});

test('I513-Q03 stay-out 4: list rows on the next page are not joined to the lead', async () => {
  const out = await linesOf([[WAIT_LEAD, 'b. List of specific diseases/procedures:', '1. Hernia of all types'], ['2. Cataracts,', '3. Benign prostatic hypertrophy']], CATARACT_Q);
  assert.ok(!out.some(item => item.line.includes('List of') && item.line.includes('Cataracts')), JSON.stringify(out));
});

const MATERNITY_Q = 'Is maternity expense cover available?';
const PARENTHOOD = '3. Parenthood: Covers Maternity Expenses, embryo freezing costs and IVF treatments post waiting period of 2 years.';

test('E11-q06 row 1: a wrapped add-on title row keeps the add-on list open, so a later row stays addOn in ranked and floor mode', async () => {
  const page = ['The Policy offers following Add on Covers:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', '2. Unlimited Restore (Add on):', 'Provides unlimited restoration in a Policy Year.', PARENTHOOD];
  for (const mode of ['ranked', 'floor']) {
    const out = await linesOf([page], MATERNITY_Q, mode);
    const row = out.find(item => item.line === PARENTHOOD);
    assert.ok(row, `${mode}: ${JSON.stringify(out)}`);
    assert.equal(row.addOn, true, mode);
    assert.equal(row.conditional, true, mode);
  }
  const wrap = (await linesOf([page], 'unlimited restoration in a policy year')).find(item => item.line.startsWith('Provides unlimited restoration'));
  assert.ok(wrap);
  assert.notEqual(wrap.addOn, true);
  assert.equal(wrap.conditional, true);
});

test('E11-q06 stay-out 1: a wrapped title row in a list that is not an add-on list sets no addOn and no conditional', async () => {
  const page = ['The Policy covers the following benefits:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', '2. Restore Benefit:', 'Provides restoration of the sum insured once in a Policy Year.', '3. Maternity: We will cover Maternity Expenses up to the limit in the Policy Schedule.'];
  const row = (await linesOf([page], MATERNITY_Q)).find(item => item.line.startsWith('3. Maternity'));
  assert.ok(row);
  assert.notEqual(row.addOn, true);
  assert.notEqual(row.conditional, true);
});

test('E11-q06 stay-out 2: an unlabelled line after an add-on row that is not a colon title row closes the list (not addOn)', async () => {
  const page = ['The Policy offers following Add on Covers:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', 'Separately, we will cover Maternity Expenses incurred during the policy period as stated in the schedule.', PARENTHOOD];
  const out = await linesOf([page], MATERNITY_Q);
  assert.notEqual(out.find(item => item.line.startsWith('Separately'))?.addOn, true, JSON.stringify(out));
});

test('E11-q06 stay-out 3: a "1." sibling after a numbered add-on lead-in is not taken as its row (keeps today\'s heading reading, no unflagged window)', async () => {
  const page = ['23. Advance procedures up to half of the sum insured. Add on covers (available on payment of additional premium):', '1. Removal of Room & ICU rent sub-limits', '2. Removal of Ayurvedic and homeopathic cover in this plan for the policy year'];
  const out = await linesOf([page], 'Is there a room rent limit?');
  assert.ok(!out.some(item => item.line === '1. Removal of Room & ICU rent sub-limits' && item.conditional !== true), JSON.stringify(out));
});

test('I513-Q03 stay-out 5: an exclusion-code line in sequence after the list rows is never joined to the list', async () => {
  const out = await linesOf([['b. List of specific diseases/procedures:', '1. Hernia of all types', '2. Cataracts,', '3. Thirty day waiting period - Code- Excl03', 'Expenses related to the treatment of any illness within 30 days from the first policy commencement date shall be excluded.']], CATARACT_Q);
  const block = out.find(item => item.line.includes('2. Cataracts,'));
  assert.ok(block, JSON.stringify(out));
  assert.ok(!block.line.includes('Thirty day'), block.line);
});

test('E11-q06 stay-out 4: a base section after the add-on rows, in sequence or restarting at 1, is never addOn', async () => {
  const rows = ['The Policy offers following Add on Covers:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', '2. Unlimited Restore (Add on):', 'Provides unlimited restoration in a Policy Year.'];
  const base = 'We will cover Maternity Expenses incurred during the policy period as stated in the schedule.';
  const cases = [
    [...rows, '3. Basic Covers', base],
    [...rows, '3. Basic Covers', `1. In-patient Treatment: ${base}`],
    [...rows, `1. Maternity: ${base}`],
  ];
  for (const lines of cases) {
    for (const mode of ['ranked', 'floor']) {
      const out = await linesOf([lines], MATERNITY_Q, mode);
      const row = out.find(item => item.line.includes('We will cover Maternity'));
      assert.ok(row, `${lines.at(-1)} (${mode}): ${JSON.stringify(out)}`);
      assert.notEqual(row.addOn, true, `${lines.at(-1)} (${mode})`);
    }
  }
});
