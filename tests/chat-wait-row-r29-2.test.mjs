import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { keepWaitRow } from '../src/backend/services/chat-v1-service.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';
import { expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';

// R29-2 (a): a wait-list row (a list item under a "listed conditions ... 24 months" lead-in on the same page) that prints the question's row topic is
// marked by the ranked insurer lines and kept by chat inside the same limits (keepWaitRow); story words never mark a row.
// Synthetic packs only: every sentence is written for this file.

const HOUSEHOLD = 'hh-1';
const HOLDING = 'hold-1';
const VERSION = 'ver_wait_row_1';
const WAIT_LEAD = 'a. Expenses related to the treatment of the below listed Conditions, surgeries/treatments shall be excluded until the expiry of 24 months of continuous coverage after the date of inception of the first policy with us.';
const SIBLING = 'b. In case of enhancement of sum insured the exclusion shall apply afresh to the extent of sum insured increase.';
const CATARACT_ROW = 'Hydrocele, varicocele, rectocele, spermatocele xii. Cataract, Glaucoma, Diseases of the vitreous and retina xiii. Unless malignant, all internal tumors, cysts and nodules.';
const WAIT_PAGE = [
  '17. Specified disease/procedure waiting period',
  WAIT_LEAD,
  SIBLING,
  'f. List of specific disease/procedures:',
  'i. Deviated nasal septum, chronic suppurative otitis media ii. Stapedectomy, mastoidectomy iii. Fibroids, endometriosis.',
  CATARACT_ROW,
];
const FILLER = [
  ['The company shall not be liable for any claim arising from war or nuclear risks.'],
  ['Grievances can be raised with the insurer within fifteen days of the decision.'],
  ['Cataract surgery is a day care procedure and the claim is paid on the bill submitted by the hospital.'],
];
// Each element is one page; a page is an array of printed lines.
function wordingFor(pages) {
  const texts = [...pages, ...FILLER].map(lines => lines.join('\n'));
  const body = {
    packVersion: 'e'.repeat(64), product: { productId: 'prod_wait_row' }, version: { versionId: VERSION },
    documents: [{ documentId: 'doc_wr', sha256: 'd'.repeat(64), pages: texts.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: texts.map((text, i) => ({ id: `doc_wr:p${i + 1}:c0`, documentId: 'doc_wr', pageNumber: i + 1, text })),
  };
  return createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId: VERSION }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
}
const ranked = (pages, q) => wordingFor(pages).linesFor({
  householdId: HOUSEHOLD, holdingIds: [HOLDING], question: `${q} ${expandLay(q)}`.trim(), topicQuestion: q, limit: 60, mode: 'ranked',
});
const CATARACT_Q = 'Is there a waiting period for cataract surgery? How long?';

test('A1 fires: the cataract row under the listed-conditions wait lead-in is marked with its topic and carries the lead-in', async () => {
  const out = await ranked([WAIT_PAGE], CATARACT_Q);
  const row = out.find(item => item.line === CATARACT_ROW);
  assert.ok(row, JSON.stringify(out.map(item => item.line)));
  assert.equal(row.waitRow, 'cataract');
  assert.equal(row.lead?.line, WAIT_LEAD);
  // Only rows that print the topic are marked.
  assert.deepEqual(out.filter(item => item.waitRow !== undefined).map(item => item.line), [CATARACT_ROW]);
});

test('A2 stays off: a sibling clause of the lead-in ("b. In case of enhancement ...") is not a row', async () => {
  const out = await ranked([WAIT_PAGE], 'Does the exclusion apply afresh when I enhance my sum insured?');
  assert.ok(out.some(item => item.line === SIBLING), 'sibling line is a candidate');
  assert.equal(out.filter(item => item.waitRow !== undefined).length, 0, JSON.stringify(out.filter(item => item.waitRow !== undefined)));
});

test('A2b stays off: a roman sibling of a lead-in that prints "i. Expenses ..." inside it is not a row', async () => {
  const lead = 'b. Specified disease/procedure waiting period: Code - Excl02 i. Expenses related to the treatment of the listed Conditions, surgeries/treatments shall be excluded until the expiry of 24 months of continuous coverage.';
  const sib = 'ii. In case of enhancement of sum insured the exclusion shall apply afresh to the extent of sum insured increase.';
  const out = await ranked([['4. Exclusions', lead, sib]], 'Does the exclusion apply afresh when I enhance my sum insured?');
  assert.ok(out.some(item => item.line === sib), JSON.stringify(out.map(item => item.line)));
  assert.equal(out.filter(item => item.waitRow !== undefined).length, 0, JSON.stringify(out.filter(item => item.waitRow !== undefined)));
});

test('A3 stays off: the row is never marked across a page break, a heading, a new exclusion code, or under a lead-in with no wait', async () => {
  const pageBreak = await ranked([WAIT_PAGE.slice(0, 4), [CATARACT_ROW]], CATARACT_Q);
  const heading = await ranked([[...WAIT_PAGE.slice(0, 4), 'SECTION C. CLAIMS', CATARACT_ROW]], CATARACT_Q);
  const newCode = await ranked([[...WAIT_PAGE.slice(0, 4), '18. Investigation and evaluation (Code - Excl04) expenses related to admission primarily for diagnostics are excluded.', CATARACT_ROW]], CATARACT_Q);
  const noWait = await ranked([['The following day care procedures are covered:', 'i. Lithotripsy ii. Cataract surgery iii. Dialysis']], CATARACT_Q);
  for (const [name, out] of [['page break', pageBreak], ['heading', heading], ['exclusion code', newCode], ['no wait lead-in', noWait]]) {
    assert.equal(out.filter(item => item.waitRow !== undefined).length, 0, `${name}: ${JSON.stringify(out.filter(item => item.waitRow !== undefined))}`);
  }
});

// Story words printed in the pack outside any wait-list row, each the rarest own word of its question.
const STORY_PAGE = [
  'A member expecting a planned admission should tell us 48 hours before it.',
  'If the insured prefers a non-network hospital, the claim is paid by reimbursement.',
  'The insured shall bear the ratable proportion of the total associated medical expenses.',
];
for (const [word, q] of [['expect', 'We are expecting next month, what happens?'], ['prefer', 'My father prefers Apollo, is that fine?'], ['bear', 'How much will we bear ourselves?']]) {
  test(`A4 stays off: the story word "${word}" never marks a row`, async () => {
    assert.ok(contentTerms(q).includes(word), `${word} is an own term of the question`);
    const out = await ranked([WAIT_PAGE, STORY_PAGE], q);
    assert.ok(out.some(item => contentTerms(item.line).includes(word)), `${word} is printed in the pack`);
    assert.equal(out.filter(item => item.waitRow !== undefined).length, 0, JSON.stringify(out.filter(item => item.waitRow !== undefined)));
  });
}

test('A5 residual (recorded, not tuned): a story word printed inside a wait-list row marks that row', async () => {
  const page = [...WAIT_PAGE.slice(0, 4), 'xiv. Surgery for a member expecting a hernia repair xv. Varicose veins.'];
  const out = await ranked([page], 'We are expecting next month, what happens?');
  assert.deepEqual(out.filter(item => item.waitRow !== undefined).map(item => item.waitRow), ['expect']);
});

test('A6 fires: an own-wait list ("i. 24 Months waiting period" then numbered rows) marks its row (no lead: the sub-heading is too short) and its block', async () => {
  const head = 'i. 24 Months waiting period';
  const rowLine = '1. Cataract surgery and other diseases of the eye lens.';
  const out = await ranked([['4. Waiting periods', head, rowLine, '2. Hernia of all types and hydrocele repair.']], CATARACT_Q);
  const marked = out.filter(item => item.waitRow === 'cataract');
  assert.ok(marked.some(item => item.line === rowLine && item.lead === undefined), JSON.stringify(marked));
  assert.ok(marked.some(item => item.line.startsWith(`${head} ${rowLine}`) && item.lead === undefined), JSON.stringify(marked));
});

test('A7 fires: a "List of" list keeps the wait lead-in it opened under, past an exclusion code line; a short row is marked through its block', async () => {
  const page = ['17. Specified disease waiting period', WAIT_LEAD, '(Code - Excl02) The conditions below are excluded for that period.', 'f. List of specific diseases/procedures:', 'i. Hernia of all types, including inguinal and umbilical hernia repair surgery.', 'ii. Cataract.'];
  const hernia = await ranked([page], 'Is there a waiting period for hernia?');
  const row = hernia.find(item => item.line.startsWith('i. Hernia of all types'));
  assert.equal(row?.waitRow, 'hernia', JSON.stringify(hernia.filter(item => item.waitRow !== undefined)));
  assert.equal(row.lead?.line, WAIT_LEAD);
  const cataract = await ranked([page], CATARACT_Q);
  const block = cataract.find(item => item.waitRow === 'cataract');
  assert.ok(block && block.line.startsWith(WAIT_LEAD) && block.line.endsWith('ii. Cataract.') && block.lead === undefined, JSON.stringify(cataract.filter(item => item.waitRow !== undefined)));
});

// keepWaitRow (pure): ranked items and sent lines as chat holds them.
const item = (id, line, score, extra = {}) => ({ chunkId: `c${id}`, versionId: VERSION, holdingId: HOLDING, page: 1, line, excluded: false, floor: false, score, ...extra });
const lead = item('L', WAIT_LEAD, 1);
const row = item('R', CATARACT_ROW, 2, { waitRow: 'cataract', lead: { chunkId: 'cL', versionId: VERSION, holdingId: HOLDING, page: 1, line: WAIT_LEAD, excluded: false } });
const fillers = Array.from({ length: 6 }, (_, i) => item(i, `Filler line ${i} about the waiting period for surgery, long enough to count against the budget here.`, 10 - i));

test('K1 fires: with no sent line printing the topic, the lead-in and the row replace the lowest ranked sent lines within the limits', () => {
  const ranks = [...fillers, row, lead];
  const out = keepWaitRow({ lines: fillers, ranked: ranks, keep: [], modelCap: 6, charBudget: 900, minScore: 0 });
  assert.deepEqual(out.slice(-2).map(x => x.line), [WAIT_LEAD, CATARACT_ROW]);
  assert.ok(out.length <= 6 && out.reduce((sum, x) => sum + x.line.length, 0) <= 900);
  assert.deepEqual(out.slice(0, -2).map(x => x.chunkId), fillers.slice(0, out.length - 2).map(x => x.chunkId), 'drops from the bottom of the ranking');
});

test('K2 stays off: a sent line already prints the topic, or no ranked item is a wait row', () => {
  const sent = [...fillers.slice(0, 3), item('C', 'Cataract surgery is a day care procedure.', 5)];
  assert.equal(keepWaitRow({ lines: sent, ranked: [...sent, row, lead], keep: [], modelCap: 6, charBudget: 900, minScore: 0 }), sent);
  const plain = { ...row, waitRow: undefined };
  assert.equal(keepWaitRow({ lines: fillers, ranked: [...fillers, plain, lead], keep: [], modelCap: 6, charBudget: 900, minScore: 0 }), fillers);
});

test('K3 all-or-nothing: kept lines are never dropped, and if the pair does not fit nothing changes', () => {
  const keep = fillers.slice(0, 5);
  const lines = [...keep];
  assert.equal(keepWaitRow({ lines, ranked: [...fillers, row, lead], keep, modelCap: 6, charBudget: 900, minScore: 0 }), lines);
  assert.equal(keepWaitRow({ lines: fillers, ranked: [...fillers, row, lead], keep: [], modelCap: 6, charBudget: 300, minScore: 0 }), fillers);
});

test('K4 fires: a lead-in that is not in the ranked pool is still added (from the row), before the row', () => {
  const out = keepWaitRow({ lines: fillers, ranked: [...fillers, row], keep: [], modelCap: 6, charBudget: 900, minScore: 0 });
  assert.deepEqual(out.slice(-2).map(x => x.line), [WAIT_LEAD, CATARACT_ROW]);
});

test('K5 fires: a row with no lead-in (a block that holds its wait) is added alone', () => {
  const block = { ...row, lead: undefined, line: `${WAIT_LEAD} f. List of specific diseases: i. Hernia. ii. Cataract.` };
  const out = keepWaitRow({ lines: fillers, ranked: [...fillers, block], keep: [], modelCap: 6, charBudget: 900, minScore: 0 });
  assert.equal(out.at(-1).line, block.line);
  assert.ok(!out.some(x => x.line === WAIT_LEAD));
});
