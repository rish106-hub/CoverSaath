import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { containsIdentifier } from '../src/features/chat-answer-guard/index.js';
import { contentTerms, isNoisyWindow } from '../src/features/insurance-rules/clause-answer.js';

// Ranked mode of insurerWording.linesFor (model input, no floor) against floor mode. Pure: stub deps, synthetic pack, no database.

const HOUSEHOLD = 'hh-1';
const HOLDING = 'hold-1';
const VERSION = 'ver_rank_1';
const TESTS_LINE = 'Expenses incurred for medical tests 30 days prior to admission are payable under pre-hospitalisation.';
const CATARACT_LINE = 'Cataract surgery is covered up to the sum insured after a waiting period of 24 months.';
const PHONE_LINE = 'Medical tests before admission questions can be raised on +91 90000 00000 during working hours.';
const MAIL_LINE = 'Medical tests before admission claims can be mailed to claims@insurer.example.invalid for review.';
const texts = [
  TESTS_LINE, CATARACT_LINE, PHONE_LINE, MAIL_LINE,
  'Room rent is limited to one percent of the sum insured per day for a standard room.',
  'The company shall not be liable for any claim arising from war or nuclear risks.',
];
const body = {
  packVersion: 'e'.repeat(64), product: { productId: 'prod_rank' }, version: { versionId: VERSION },
  documents: [{ documentId: 'doc_rank', sha256: 'd'.repeat(64), pages: texts.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: texts.map((text, i) => ({ id: `doc_rank:p${i + 1}:c0`, documentId: 'doc_rank', pageNumber: i + 1, text })),
};
const wording = ({ linkHousehold = HOUSEHOLD } = {}) => createInsurerWording({
  fssHandoffs: { linkFor: async () => ({ householdId: linkHousehold, versionId: VERSION }) },
  referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body, signature: signatureFor(body) } : null) },
  holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
});
const ask = (w, question, extra = {}) => w.linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, ...extra });

test('ranked mode puts the answering line in the top 3 with a floor flag', async () => {
  const q = 'Are tests before admission covered?';
  const ranked = await ask(wording(), q, { limit: 3, mode: 'ranked' });
  assert.ok(ranked.slice(0, 3).some(item => item.line === TESTS_LINE), JSON.stringify(ranked));
  for (const item of ranked) assert.equal(typeof item.floor, 'boolean');
});

test('ranked mode respects limit', async () => {
  const ranked = await ask(wording(), 'Are tests before admission covered?', { limit: 2, mode: 'ranked' });
  assert.ok(ranked.length <= 2);
});

test('ranked mode never returns a line with a phone number or e-mail', async () => {
  const ranked = await ask(wording(), 'medical tests before admission', { limit: 12, mode: 'ranked' });
  assert.ok(ranked.length > 0);
  assert.ok(!ranked.some(item => item.line === PHONE_LINE || item.line === MAIL_LINE || /90000|@/.test(item.line)));
});

test('floor mode is unchanged: same line, no floor key', async () => {
  const out = await ask(wording(), 'Is cataract covered?', { limit: 2 });
  assert.equal(out[0].line, CATARACT_LINE);
  assert.ok(!('floor' in out[0]));
});

test('a link of another household reads nothing in ranked mode', async () => {
  assert.deepEqual(await ask(wording({ linkHousehold: 'hh-other' }), 'Is cataract covered?', { mode: 'ranked', limit: 5 }), []);
});

// Ranked-retrieval safety: the same filters as floor mode, the cache, and the score contract.
const PACK_OF = (versionId, lines, packVersion = 'e'.repeat(64)) => ({
  packVersion, product: { productId: 'prod_rank' }, version: { versionId },
  documents: [{ documentId: 'doc_x', sha256: 'd'.repeat(64), pages: lines.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: lines.map((text, i) => ({ id: `doc_x:p${i + 1}:c0`, documentId: 'doc_x', pageNumber: i + 1, text })),
});
const wordingOver = ({ getBody, holding = { documentId: 'd1' }, readable = new Set(['d1']), versionId = VERSION } = {}) => createInsurerWording({
  fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId }) },
  referenceCache: { get: async key => { const b = getBody(); return key === packCacheKey('pages', versionId) ? { body: b, signature: signatureFor(b) } : null; } },
  holdingRepository: { getHolding: async () => holding, readableDocuments: async () => readable },
});
const GOOD_TB = 'Tubercular treatment is covered up to the sum insured after the waiting period applies to this policy.';

test('R1: ranked mode drops identifier, noisy, too-short and too-long windows even for a question using their words', async () => {
  const idLine = 'Tubercular treatment claim reference PAN ABCDE1234F is kept for verification of the cover.';
  const noisyLine = 'TUBERCULAR TREATMENT COVER LIMITS APPLY HERE ALWAYS AND EVERYWHERE';
  const shortLine = 'Tubercular cover.';
  const longLine = `Tubercular treatment cover ${'applies under the stated conditions and limits of the policy '.repeat(12)}end`;
  assert.equal(containsIdentifier(idLine), true);
  assert.equal(isNoisyWindow(noisyLine), true);
  assert.ok(shortLine.length < 20 && longLine.length > 600);
  const b = PACK_OF('ver_r1', [GOOD_TB, idLine, noisyLine, shortLine, longLine]);
  const w = wordingOver({ getBody: () => b, versionId: 'ver_r1' });
  const out = await ask(w, 'tubercular treatment cover', { mode: 'ranked', limit: 20 });
  assert.ok(out.some(item => item.line === GOOD_TB), JSON.stringify(out));
  const bad = new Set([idLine, noisyLine, shortLine, longLine]);
  assert.deepEqual(out.filter(item => bad.has(item.line) || /ABCDE1234F/.test(item.line) || item.line.length < 20 || item.line.length > 600), []);
});

test('R2: ranked mode with no holding returns nothing', async () => {
  const w = wordingOver({ getBody: () => body, holding: null });
  assert.deepEqual(await ask(w, 'Is cataract covered?', { mode: 'ranked', limit: 5 }), []);
});

test('R3: ranked mode with no readable document returns nothing', async () => {
  const w = wordingOver({ getBody: () => body, readable: new Set() });
  assert.deepEqual(await ask(w, 'Is cataract covered?', { mode: 'ranked', limit: 5 }), []);
});

test('R4: ranked items have a finite positive score, sorted descending', async () => {
  const out = await ask(wording(), 'Are tests before admission covered by the sum insured?', { mode: 'ranked', limit: 12 });
  assert.ok(out.length >= 2, JSON.stringify(out));
  for (const item of out) assert.ok(Number.isFinite(item.score) && item.score > 0, JSON.stringify(item));
  for (let i = 1; i < out.length; i++) assert.ok(out[i - 1].score >= out[i].score, JSON.stringify(out.map(x => x.score)));
});

test('R5: same version and packVersion but changed chunk text is re-read, never the old text', async () => {
  const OLD = 'Dialysis sessions are covered up to the sum insured after the waiting period ends.';
  const NEW = 'Dialysis sessions are excluded entirely from the policy wording after the waiting period ends.';
  let current = PACK_OF('ver_r5', [OLD, GOOD_TB]);
  const w = wordingOver({ getBody: () => current, versionId: 'ver_r5' });
  const first = await ask(w, 'dialysis sessions covered', { mode: 'ranked', limit: 5 });
  assert.ok(first.some(item => item.line === OLD), JSON.stringify(first));
  current = PACK_OF('ver_r5', [NEW, GOOD_TB]);
  assert.notEqual(signatureFor(current), signatureFor(PACK_OF('ver_r5', [OLD, GOOD_TB])));
  const second = await ask(w, 'dialysis sessions covered', { mode: 'ranked', limit: 5 });
  assert.ok(second.some(item => item.line === NEW), JSON.stringify(second));
  assert.ok(!second.some(item => item.line === OLD), JSON.stringify(second));
});

test('R6: a question with no content terms returns nothing in ranked mode', async () => {
  assert.deepEqual(contentTerms('is it?'), []);
  assert.deepEqual(await ask(wording(), 'is it?', { mode: 'ranked', limit: 5 }), []);
});

// FIX-GR002 (issue #400): the addOn flag marks only a labelled row of a list whose lead says its rows are add-ons; conditional stays wider.
const ADD_ON_QUESTION = 'Is maternity expense cover available?';
const ADD_ON_ROW = '8. Parenthood: Covers Maternity Expenses and New Born baby expenses up to the limit in the Policy Schedule.';
const addOnPage = lines => lines.join('\n');
const linesOf = async (pages, mode = 'ranked') => ask(wordingOver({ getBody: () => PACK_OF('ver_addon', pages), versionId: 'ver_addon' }), ADD_ON_QUESTION, { mode, limit: 12 });
const rowFor = (out, text) => out.find(item => item.line.includes(text));

test('FIX-GR002: a labelled row of an "Add on Covers" list is addOn and conditional, in ranked and floor mode', async () => {
  const pages = [addOnPage(['The Policy offers following Add on Covers:', '7. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', ADD_ON_ROW])];
  for (const mode of ['ranked', undefined]) {
    const row = rowFor(await linesOf(pages, mode), 'Parenthood');
    assert.ok(row, `mode ${mode}`);
    assert.equal(row.addOn, true, `mode ${mode}`);
    assert.equal(row.conditional, true, `mode ${mode}`);
  }
});

test('FIX-GR002: a list led by "irrespective of any add-on opted" gives no addOn row', async () => {
  const pages = [addOnPage(['The Policy covers the following, irrespective of any add-on opted:', '7. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', ADD_ON_ROW])];
  const row = rowFor(await linesOf(pages), 'Parenthood');
  assert.ok(row);
  assert.notEqual(row.addOn, true);
});

test('FIX-GR002: a "Notes:" line and an "a." line after the add-on rows are not addOn', async () => {
  const pages = [addOnPage(['The Policy offers following Add on Covers:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', '2. Parenthood: Covers Maternity Expenses up to the limit in the Policy Schedule.', 'Notes:', 'a. We will cover Maternity Expenses incurred during the policy period as stated in the schedule.'])];
  const out = await linesOf(pages);
  const row = out.find(item => item.line.includes('a. We will cover'));
  assert.ok(row, JSON.stringify(out));
  assert.notEqual(row.addOn, true);
});

test('FIX-GR002: an add-on heading, an un-headed paragraph, a plan name and a rider word are conditional at most, never addOn', async () => {
  const cases = [
    [['7. Add on Covers', 'We will cover Maternity Expenses incurred during the policy period as stated in the schedule.'], 'We will cover'],
    [['The Policy offers following Add on Covers:', '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.', 'Separately, we will cover Maternity Expenses incurred during the policy period as stated in the schedule.'], 'Separately'],
    [['Under the Platinum plan we will cover Maternity Expenses incurred during the policy period as stated in the schedule.'], 'Platinum'],
    [['We will cover Maternity Expenses, and an optional add-on or rider may raise the limit as stated in the schedule.'], 'optional add-on'],
  ];
  for (const [lines, needle] of cases) {
    const row = rowFor(await linesOf([addOnPage(lines)]), needle);
    assert.ok(row, needle);
    assert.notEqual(row.addOn, true, needle);
  }
});

// P7 (T1.3, issue #418): a line that scopes itself to a named optional benefit ("under this benefit") after an optional-benefits title on the same page is
// conditional. It never sets addOn, never crosses a page and closes at a base-section heading. Synthetic text; each row runs in ranked and floor mode.
const P7_QUESTION = 'Is there a room rent limit?';
const p7Rows = async (pages, mode, question = P7_QUESTION) => ask(wordingOver({ getBody: () => PACK_OF('ver_p7', pages.map(lines => lines.join('\n'))), versionId: 'ver_p7' }), question, { mode, limit: 20 });
const p7Check = async (title, pages, needle, check, question) => {
  for (const mode of ['ranked', 'floor']) {
    const out = await p7Rows(pages, mode, question);
    const row = rowFor(out, needle);
    assert.ok(row, `${title} (${mode}): ${JSON.stringify(out)}`);
    check(row, `${title} (${mode})`);
  }
};
const P7_NO_LIMIT = '(iii) No limit on Room Rent/ICU charges applicable under this benefit provided the room rent charges are reasonable.';
const P7_DEICTIC = 'The room rent limit under this cover is independent of the base Sum Insured room rent limit.';

test('P7 optional scope: row 1 a deictic line after an all-caps optional benefits title is conditional, never addOn', async () => {
  await p7Check('row 1', [['OPTIONAL BENEFITS (Plan A)', P7_NO_LIMIT]], 'No limit on Room Rent', (row, msg) => {
    assert.equal(row.conditional, true, msg);
    assert.notEqual(row.addOn, true, msg);
  });
});

test('P7 optional scope: row 2 a deictic line after a numbered optional benefits heading is conditional', async () => {
  await p7Check('row 2', [['5. Optional Benefits', P7_DEICTIC]], 'independent of the base', (row, msg) => assert.equal(row.conditional, true, msg));
});

test('P7 optional scope: row 3 a line under an optional title with no deictic phrase is not conditional', async () => {
  await p7Check('row 3', [['5. Optional Benefits', 'Room rent limit is a single private room.']], 'single private room', (row, msg) => assert.notEqual(row.conditional, true, msg));
});

test('P7 optional scope: row 4 a deictic line with no optional title is not conditional', async () => {
  await p7Check('row 4', [['This benefit is payable once per policy year within the room rent limit.']], 'payable once per policy year', (row, msg) => assert.notEqual(row.conditional, true, msg));
});

test('P7 optional scope: row 5 the scope never crosses a page', async () => {
  await p7Check('row 5', [['5. Optional Benefits'], ['Room rent limit is not applicable under this benefit provided the charges are reasonable.']], 'not applicable under this benefit', (row, msg) => assert.notEqual(row.conditional, true, msg));
});

test('P7 optional scope: row 6 a base-section heading closes the scope', async () => {
  await p7Check('row 6', [['Optional Covers', '4. Exclusions', 'Room rent limit does not apply to charges under this benefit provided the charges are reasonable.']], 'does not apply to charges under this benefit', (row, msg) => assert.notEqual(row.conditional, true, msg));
});

test('P7 optional scope: row 7 a sentence that mentions an optional cover never opens a scope', async () => {
  await p7Check('row 7', [['v. Optional Cover “Smart Returns” and “Voluntary Deductible” cannot be opted together.', 'Room rent limit is waived under this cover when the sum insured benefit is payable.']], 'waived under this cover', (row, msg) => assert.notEqual(row.conditional, true, msg));
});

test('P7 optional scope: row 8 an AYUSH clause under a numbered heading stays unmarked and its text is unchanged', async () => {
  const text = 'The Company shall indemnify medical expenses incurred for inpatient care treatment under Ayurveda in any AYUSH Hospital.';
  await p7Check('row 8', [['4.2. AYUSH Treatment', text]], 'inpatient care treatment under Ayurveda', (row, msg) => {
    assert.notEqual(row.conditional, true, msg);
    assert.equal(row.line, text, msg);
  }, 'Is AYUSH treatment under Ayurveda covered in a hospital?');
});

test('P7 optional scope: row 9 a room, board and nursing clause stays unmarked and its text is unchanged', async () => {
  const text = '1. Room, Board & Nursing expenses are covered up to one percent of the Sum Insured per day in a hospital.';
  await p7Check('row 9', [[text]], 'Room, Board & Nursing', (row, msg) => {
    assert.notEqual(row.conditional, true, msg);
    assert.equal(row.line, text, msg);
  }, 'Are room board and nursing expenses covered per day?');
});

test('P7 optional scope: row 10 an optional title before an add-on list leaves addOn exactly as the add-on list rules set it', async () => {
  const labelled = '1. Hospital Cash: Pays a fixed amount for each day of hospitalisation room rent limit benefit payable.';
  const plain = 'Separately, the room rent limit is covered as stated in the schedule for the sum insured.';
  const pages = [['5. Optional Benefits', 'The Policy offers following Add on Covers:', labelled, plain]];
  for (const mode of ['ranked', 'floor']) {
    const out = await p7Rows(pages, mode);
    assert.equal(rowFor(out, 'Hospital Cash')?.addOn, true, `row 10 labelled (${mode}): ${JSON.stringify(out)}`);
    assert.notEqual(rowFor(out, 'Separately')?.addOn, true, `row 10 plain (${mode}): ${JSON.stringify(out)}`);
  }
});
