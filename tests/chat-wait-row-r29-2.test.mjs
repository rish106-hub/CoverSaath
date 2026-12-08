import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { keepWaitRow } from '../src/backend/services/chat-v1-service.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';
import { expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';
import { listedWaitLead } from '../src/features/insurance-rules/listed-wait.js';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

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
  // #623 fix round: the row topic is the question's rarest own word, and a word the pack never prints counts as rarest; "we" and "next" are printed
  // here (as in any real wording), so the story word is the rarest own word and the residual still shows.
  const out = await ranked([page, ['We will settle the claim next week.', 'We pay the next instalment after we review the bill.']], 'We are expecting next month, what happens?');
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

// #580 review pins (supervisor 2026-12-08): the marks chat uses to label another plan's or an add-on's text survive keepWaitRow, and with two wait
// lists on one page each row carries its own lead-in.
const LIST_ROWS = ['f. List of specific disease/procedures:', 'i. Deviated nasal septum, chronic suppurative otitis media ii. Stapedectomy, mastoidectomy iii. Fibroids, endometriosis.', CATARACT_ROW];
const marksOf = x => ({ conditional: x?.conditional === true, addOn: x?.addOn === true, variantPage: x?.variantPage === true });
const NO_MARKS = { conditional: false, addOn: false, variantPage: false };
const MARK_SHAPES = [
  ['plain page (no marks)', [['17. Specified disease/procedure waiting period', WAIT_LEAD, ...LIST_ROWS]], CATARACT_ROW, NO_MARKS, NO_MARKS],
  ['add-on heading', [['5. Add-on Covers', WAIT_LEAD, ...LIST_ROWS]], CATARACT_ROW, { ...NO_MARKS, conditional: true }, { ...NO_MARKS, conditional: true }],
  ['optional-cover lead-in', [['Optional Covers', 'a. Under this optional cover, expenses related to the treatment of the below listed Conditions, surgeries/treatments shall be excluded until the expiry of 24 months of continuous coverage.', ...LIST_ROWS]], CATARACT_ROW, { ...NO_MARKS, conditional: true }, NO_MARKS],
  // An add-on list whose own lead-in states the wait (an own-wait list): the row is an add-on row, its lead-in an add-on line.
  ['add-on list row', [['5. Add-on cover benefits', 'The following add-on covers for the specified surgeries are excluded until the expiry of 24 months of continuous coverage:', '1. Cataract Plus: lens upgrade for cataract surgery up to the limit in the schedule.', '2. Dental Care: outpatient dental treatment once a year.']], '1. Cataract Plus: lens upgrade for cataract surgery up to the limit in the schedule.', { ...NO_MARKS, conditional: true }, { conditional: true, addOn: true, variantPage: false }],
  ['variant page', [['ProHealth Select (A) ProHealth Select (B)', '17. Specified disease/procedure waiting period', WAIT_LEAD, ...LIST_ROWS]], CATARACT_ROW, { ...NO_MARKS, variantPage: true }, { ...NO_MARKS, variantPage: true }],
];
for (const [name, pages, rowLine, leadMarks, rowMarks] of MARK_SHAPES) {
  test(`P1 ${name}: keepWaitRow adds the lead-in and the row with the marks linesFor gave them`, async () => {
    const out = await ranked(pages, CATARACT_Q);
    const marked = out.find(x => x.waitRow === 'cataract' && x.line === rowLine);
    assert.ok(marked?.lead, JSON.stringify(out.filter(x => x.waitRow !== undefined)));
    assert.deepEqual(marksOf(marked.lead), leadMarks, 'lead-in marks from linesFor');
    assert.deepEqual(marksOf(marked), rowMarks, 'row marks from linesFor');
    // Sent lines that do not print the topic, so the gap is filled from the real ranked list.
    const kept = keepWaitRow({ lines: fillers, ranked: [...fillers, ...out.map(x => ({ ...x, score: x.score ?? 1 }))], keep: [], modelCap: 8, charBudget: 2000, minScore: 0 });
    const [addedLead, addedRow] = kept.slice(-2);
    assert.equal(addedLead.line, marked.lead.line);
    assert.equal(addedRow.line, rowLine);
    assert.deepEqual(marksOf(addedLead), leadMarks, 'lead-in keeps its marks when added');
    assert.deepEqual(marksOf(addedRow), rowMarks, 'row keeps its marks when added');
  });
}

const LEAD_24 = WAIT_LEAD;
const LEAD_48 = 'c. Expenses related to the treatment of the following listed Conditions shall be excluded until the expiry of 48 months of continuous coverage after the date of inception of the first policy with us.';
const ROW_24 = 'Hydrocele, varicocele xii. Cataract, Glaucoma, Diseases of the vitreous and retina xiii. Unless malignant, all internal tumors.';
const ROW_48 = 'Joint replacement surgery xiv. Cataract with intraocular lens upgrade beyond the standard lens xv. Spinal surgery.';
const TWO_LISTS = [['17. Specified disease/procedure waiting period', LEAD_24, 'f. List of specific disease/procedures:', 'i. Deviated nasal septum ii. Stapedectomy iii. Fibroids.', ROW_24,
  LEAD_48, 'g. List of specific disease/procedures:', 'i. Osteoarthritis ii. Osteoporosis.', ROW_48]];

test('P2 two wait lists on one page (24 and 48 months) that both print the topic: each row carries its own lead-in, and the kept row brings its own', async () => {
  const out = await ranked(TWO_LISTS, CATARACT_Q);
  const r24 = out.find(x => x.line === ROW_24);
  const r48 = out.find(x => x.line === ROW_48);
  assert.equal(r24?.waitRow, 'cataract', JSON.stringify(out.filter(x => x.waitRow !== undefined)));
  assert.equal(r48?.waitRow, 'cataract');
  assert.equal(r24.lead?.line, LEAD_24);
  assert.equal(r48.lead?.line, LEAD_48);
  // Whichever row ranks first is kept, with its own lead-in, never the other list's.
  for (const pool of [out, out.filter(x => x.line !== ROW_48)]) {
    const best = pool.find(x => typeof x.waitRow === 'string');
    const kept = keepWaitRow({ lines: fillers, ranked: [...fillers, ...pool], keep: [], modelCap: 8, charBudget: 2000, minScore: 0 });
    const [addedLead, addedRow] = kept.slice(-2);
    assert.equal(addedRow.line, best.line);
    assert.equal(addedLead.line, best.line === ROW_24 ? LEAD_24 : LEAD_48);
  }
});

// #623 fix round, review finding 1 (wrong lead): an open wait lead-in covers only the rows printed under it. Each shape starts with the 24-month
// lead-in and a hernia row, then a new wait or duration lead, a plain list or a sibling clause; the cataract line after it never carries the 24-month lead.
const HERNIA_ROW = 'i. Hernia of all types, hydrocele and fistula in anus.';
const UNLABELLED_LEAD = 'Expenses related to the treatment of the below listed Conditions shall be excluded until the expiry of 24 months of continuous coverage.';
const WRONG_LEAD_SHAPES = [
  ['new 48-month lead', [WAIT_LEAD, HERNIA_ROW, 'c. Treatment for the following eye conditions is covered only after 48 months of continuous coverage with us.', 'i. Cataract, glaucoma and diseases of the retina.']],
  ['pre-existing 36-month list', [WAIT_LEAD, HERNIA_ROW, 'b. Pre-existing diseases declared in the proposal are covered after 36 months of continuous coverage, as follows:', 'i. Cataract, glaucoma and diseases of the retina.']],
  ['day-one list', [WAIT_LEAD, HERNIA_ROW, 'The following day care procedures are covered from day one of the policy:', '1. Cataract surgery and other eye procedures done as day care.']],
  ['sibling clause', [UNLABELLED_LEAD, 'a. Hernia of all types, hydrocele and fistula in anus.', 'b. Cataract surgery is payable from day one of the policy as a day care procedure.']],
];
for (const [name, lines] of WRONG_LEAD_SHAPES) {
  test(`W1 stays off (${name}): the cataract line never carries the 24-month lead-in`, async () => {
    const out = await ranked([['17. Specified disease/procedure waiting period', ...lines]], CATARACT_Q);
    const cataract = out.filter(item => /cataract/i.test(item.line));
    assert.ok(cataract.length > 0, JSON.stringify(out.map(item => item.line)));
    for (const item of cataract) {
      assert.notEqual(item.lead?.line, WAIT_LEAD, item.line);
      assert.notEqual(item.lead?.line, UNLABELLED_LEAD, item.line);
    }
    // The day-one row and the sibling clause are not wait rows at all.
    if (name === 'day-one list' || name === 'sibling clause') assert.deepEqual(cataract.filter(item => item.waitRow !== undefined).map(item => item.line), []);
  });
}

// #623 fix round, review finding 2 (generic topic): the row topic is the question's own topic word, never a generic fallback ("surgery").
test('W2 stays off: "Is my knee surgery covered?" marks no hernia or joint-replacement row, since no wait row prints "knee"', async () => {
  const page = ['17. Specified disease/procedure waiting period', WAIT_LEAD, 'i. Hernia surgery of all types, hydrocele and fistula in anus.', 'ii. Joint replacement surgery unless due to an accident.'];
  const out = await ranked([page, ['Day care surgery is paid on the bill submitted by the hospital.', 'Any surgery needs a prior approval from the TPA.']], 'Is my knee surgery covered?');
  assert.deepEqual(out.filter(item => item.waitRow !== undefined).map(item => [item.waitRow, item.line]), []);
});
test('W2b stays off: cataract printed only in a sibling clause of the lead-in marks no row', async () => {
  const page = ['17. Specified disease/procedure waiting period', WAIT_LEAD, 'b. Cataract surgery done as day care is outside this exclusion.', 'i. Hernia of all types, hydrocele and fistula in anus.'];
  const out = await ranked([page], CATARACT_Q);
  assert.deepEqual(out.filter(item => item.waitRow !== undefined).map(item => [item.waitRow, item.line]), []);
});

// #623 fix round, review findings 4 and 6: one row through createChatV1Service. With a 4-line cap and short wait notes that outrank the wait list,
// the provider stub still receives the lead-in and the cataract row (keepWaitRow); and the listed-condition wait code answer reads the lines from
// before keepWaitRow, so the kept row (which names cataract, a wait cue and a duration) never turns the reply into that code answer (before this
// round it did: "Your plan's wording lists cataract under a waiting period: ...").
const tree = await loadTree(new URL('..', import.meta.url).pathname);
const SERVICE_ROW = 'Hydrocele, varicocele, rectocele, spermatocele, hernia of all types, fistula in anus, piles xii. Cataract and glaucoma are covered on expiry of 24 months of continuous coverage xiii. Unless malignant, all internal and external tumors, cysts and nodules.';
test('S1 service path: the provider receives the lead-in and the row, and the listed-wait code answer does not read the kept row', async () => {
  const log = [];
  const notes = Array.from({ length: 8 }, (_, i) => ({ pageNumber: 10 + i, text: `Surgery waiting period note ${String.fromCharCode(65 + i)}: waiting period applies to surgery.` }));
  const pages = [
    { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.' },
    { pageNumber: 4, text: ['17. Specified disease/procedure waiting period', WAIT_LEAD, SIBLING, 'f. List of specific disease/procedures:', 'i. Deviated nasal septum ii. Stapedectomy iii. Fibroids.', SERVICE_ROW].join('\n') },
    ...notes,
  ];
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_INSURER_LINES: '4', CHAT_ADMISSION_FOCUS_ENABLED: 'true' };
  const res = await tree.createChat({ pages, agent: tree.stubAgent({ log }), env }).ask(CATARACT_Q);
  const sent = log.find(entry => entry.task === 'answer')?.facts.map(fact => fact.value) ?? [];
  assert.equal(sent.length, 4, JSON.stringify(sent));
  assert.ok(sent.some(value => value.startsWith(WAIT_LEAD.slice(0, 60))), JSON.stringify(sent));
  assert.ok(sent.some(value => value.startsWith(SERVICE_ROW.slice(0, 60))), JSON.stringify(sent));
  assert.ok(!String(res.answer?.answer ?? '').startsWith(listedWaitLead('cataract')), res.answer?.answer);
});
