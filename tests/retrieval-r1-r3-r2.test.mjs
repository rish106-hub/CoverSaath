import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { insurerBudgetFromEnv, selectInsurerModelLines } from '../src/backend/services/chat-v1-service.js';
import { insurerPackWindows, sentenceWindows } from '../src/backend/services/policy-evidence-service.js';
import { LAY_TO_POLICY, expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';

// R1 (character budget for insurer lines), R3 (same-page chunk join, word cut) and R2 (lay -> IRDAI term expansion, clean entries only).
// Synthetic wording only; no plan text. Pure unit tests, no database.

const item = (id, line, score) => ({ chunkId: id, line, score });
const lineOf = (length, tag) => `${tag} `.padEnd(length, 'x');

// ---- R1
test('R1: ranked lines stop at the character budget, in score order', () => {
  const ranked = [item('c1', lineOf(500, 'a'), 9), item('c2', lineOf(500, 'b'), 8), item('c3', lineOf(500, 'c'), 7), item('c4', lineOf(500, 'd'), 6)];
  const out = selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 1200, minScore: 0 });
  assert.deepEqual(out.map(x => x.chunkId), ['c1', 'c2']);
});

test('R1: the first ranked line is always taken even when it exceeds the budget', () => {
  const out = selectInsurerModelLines({ floorLines: [], ranked: [item('c1', lineOf(900, 'a'), 5), item('c2', lineOf(50, 'b'), 4)], modelCap: 24, charBudget: 600, minScore: 0 });
  assert.deepEqual(out.map(x => x.chunkId), ['c1']);
});

test('R1: floor lines count against the budget first and are never dropped', () => {
  const floorLines = [item('f1', lineOf(550, 'f'), undefined)];
  const ranked = [item('c1', lineOf(100, 'a'), 5), item('c2', lineOf(100, 'b'), 4)];
  const out = selectInsurerModelLines({ floorLines, ranked, modelCap: 24, charBudget: 700, minScore: 0 });
  assert.deepEqual(out.map(x => x.chunkId), ['f1', 'c1']);
});

test('R1: a ranked line already in the floor lines is not repeated', () => {
  const same = item('c1', 'Shared line of wording about the cover.', 5);
  const out = selectInsurerModelLines({ floorLines: [same], ranked: [same, item('c2', 'Another line of wording.', 3)], modelCap: 24, charBudget: 2400, minScore: 0 });
  assert.deepEqual(out.map(x => x.chunkId), ['c1', 'c2']);
});

test('R1: score must be above the minimum; a score between 0 and the old floor of 4 now reaches the model', () => {
  const ranked = [item('c1', 'Weak but real overlap line.', 2.4), item('c2', 'No shared term line.', 0)];
  assert.deepEqual(selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 2400, minScore: 0 }).map(x => x.chunkId), ['c1']);
  assert.deepEqual(selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 2400, minScore: 4 }), []);
});

test('R1: total lines are capped at 24 and the cap never cuts floor lines', () => {
  const ranked = Array.from({ length: 40 }, (_, i) => item(`c${i}`, `Line number ${i} of wording.`, 40 - i));
  assert.equal(selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 6000, minScore: 0 }).length, 24);
  const floorLines = Array.from({ length: 3 }, (_, i) => item(`f${i}`, `Floor line ${i}.`, undefined));
  assert.equal(selectInsurerModelLines({ floorLines, ranked, modelCap: 2, charBudget: 6000, minScore: 0 }).length, 3);
});

test('R1: env bounds. Defaults 24 lines, 2400 chars, score above 0; CHAT_INSURER_CHARS is bounded to 600..6000', () => {
  assert.deepEqual(insurerBudgetFromEnv({}), { modelCap: 24, charBudget: 2400, minScore: 0 });
  assert.equal(insurerBudgetFromEnv({ CHAT_INSURER_CHARS: '599' }).charBudget, 2400);
  assert.equal(insurerBudgetFromEnv({ CHAT_INSURER_CHARS: '600' }).charBudget, 600);
  assert.equal(insurerBudgetFromEnv({ CHAT_INSURER_CHARS: '6000' }).charBudget, 6000);
  assert.equal(insurerBudgetFromEnv({ CHAT_INSURER_CHARS: '6001' }).charBudget, 2400);
  assert.equal(insurerBudgetFromEnv({ CHAT_INSURER_LINES: '25' }).modelCap, 24);
});

// ---- R3
const SHA = 'a'.repeat(64);
const packOf = chunks => ({
  documents: [...new Set(chunks.map(c => `${c.documentId}|${c.pageNumber}`))].map(key => { const [documentId, page] = key.split('|'); return { documentId, pages: [{ pageNumber: Number(page), pageSha256: SHA }] }; }),
  chunks,
});
const everything = () => true;

test('R3: two chunks of one page cut mid-sentence give one window with the first chunk id and the page', () => {
  const body = packOf([
    { id: 'd1:p3:c0', documentId: 'd1', pageNumber: 3, text: 'The insurer will refund the premium for the unexpired period if the policy holder cancels the policy and no cla' },
    { id: 'd1:p3:c1', documentId: 'd1', pageNumber: 3, text: 'im has been made during the policy period.' },
  ]);
  const found = insurerPackWindows({ body, match: everything, limit: 10 });
  assert.equal(found.length, 1);
  assert.equal(found[0].chunkId, 'd1:p3:c0');
  assert.equal(found[0].page, 3);
  assert.match(found[0].line, /no cla im has been made during the policy period\.$/);
});

test('R3: chunks of different pages or documents are never joined', () => {
  const body = packOf([
    { id: 'd1:p3:c0', documentId: 'd1', pageNumber: 3, text: 'A sentence that is cut at the end of the page and' },
    { id: 'd1:p4:c0', documentId: 'd1', pageNumber: 4, text: 'continues on the next page as a new window.' },
    { id: 'd2:p4:c0', documentId: 'd2', pageNumber: 4, text: 'continues in another document on the same page number.' },
  ]);
  const found = insurerPackWindows({ body, match: everything, limit: 10 });
  assert.deepEqual(found.map(x => [x.chunkId, x.page]), [['d1:p3:c0', 3], ['d1:p4:c0', 4], ['d2:p4:c0', 4]]);
});

test('R3: a long window with no early sentence end is cut at a space, never mid-word', () => {
  const words = Array.from({ length: 60 }, (_, i) => `coverword${i}`).join(' ');
  const windows = sentenceWindows(words);
  assert.ok(windows.length > 1);
  const vocabulary = new Set(words.split(' '));
  for (const { text } of windows) {
    assert.ok(text.length <= 300);
    for (const word of text.split(' ')) assert.ok(vocabulary.has(word), `cut mid-word: ${word}`);
  }
});

test('R3: window text and its chunkId|line id are stable across runs and the quote is exact', () => {
  const body = packOf([
    { id: 'd1:p1:c0', documentId: 'd1', pageNumber: 1, text: 'The grace period for renewal is thirty days from the due date and cover con' },
    { id: 'd1:p1:c1', documentId: 'd1', pageNumber: 1, text: 'tinues without a break when the renewal premium is paid within it.' },
  ]);
  const idOf = ({ chunkId, line }) => createHash('sha256').update(`${chunkId}|${line}`).digest('hex');
  const first = insurerPackWindows({ body, match: everything, limit: 10 });
  const second = insurerPackWindows({ body, match: everything, limit: 10 });
  assert.deepEqual(first.map(idOf), second.map(idOf));
  const printed = 'The grace period for renewal is thirty days from the due date and cover con tinues without a break when the renewal premium is paid within it.';
  assert.equal(first[0].line, printed);
});

// ---- R2
const IRDAI_STANDARD_TERMS = new Set(contentTerms(
  'any illness within 30 days from the first policy commencement date is excluded. specified disease or procedure listed conditions waiting period. '
  + 'co-payment deductible: the part of an admissible claim the insured bears. portability: port to another insurer. migration: migrate to another plan.'
  + ' multiple policies: the insured person may choose the policy for settlement of the claim and claim the balance amount.'
  // R28-2: IRDAI "Room, Boarding and Nursing Expenses". The bare "boarding and nursing" form is listed too because CANON folds "room, boarding" into roomrent.
  + ' room, boarding and nursing expenses as provided by the hospital; boarding and nursing expenses.'));

test('R2: each clean entry expands and cites only terms found in IRDAI standard text', () => {
  const asks = ['What is the initial waiting period?', 'Is there a 30-day waiting period?', 'Which specific diseases wait longer?', 'Is there cost sharing?',
    'Can I switch insurer?', 'Can I switch plan?', 'Can I claim the same bill on both policies?', 'Is there a limit on room rent?'];
  for (const ask of asks) {
    const extra = expandLay(ask);
    assert.ok(extra.length > 0, ask);
    for (const term of contentTerms(extra)) assert.ok(IRDAI_STANDARD_TERMS.has(term), `${term} (${ask}) is not IRDAI standard wording`);
  }
  // 5 R2 entries plus the 8 T9 IRDAI lay entries (covered by tests/insurer-wording-recall.test.mjs) plus the T3.10 co-payment lay orders plus the #502 multiple-policies entry plus the R28-2 room entry. A new entry must update this count on purpose.
  // R28-2: one IRDAI-sourced lay entry (room, boarding and nursing).
  assert.equal(LAY_TO_POLICY.length, 16);
});

test('R2: out-of-scope questions gain no terms, and fitted triggers are not shipped', () => {
  for (const ask of ['What premium will I pay next year?', 'Should I take this medicine for my cough?', 'Hello there',
    'Is a bigger room covered?', 'What is the deadline to claim?', 'Is fraud covered?', 'Can I move to another plan?', 'part of the claim kitna katega',
    'Is this policy good?', 'What are the other policy conditions?', 'Is it covered in another policy year?', 'Compare both plans']) {
    assert.equal(expandLay(ask), '', ask);
  }
  assert.equal(expandLay(undefined), '');
});

test('R2: the question keeps its own terms when the expansion is appended', () => {
  const ask = 'What is the initial waiting period?';
  const widened = contentTerms(`${ask} ${expandLay(ask)}`);
  for (const term of contentTerms(ask)) assert.ok(widened.includes(term), term);
  assert.ok(widened.length > contentTerms(ask).length);
});

test('R2 #502: both-policies questions expand to the IRDAI multiple-policies terms; single-policy and plan questions do not', () => {
  for (const ask of ['Can I claim the same hospital bill on both policies?', 'I have two policies, which pays first?',
    'Can I use more than one policy for one bill?', 'I already have another policy, can I claim the balance?', 'Can I claim under multiple health policies?']) {
    assert.equal(expandLay(ask), 'multiple policies settlement choose balance', ask);
  }
  for (const ask of ['Is this policy good?', 'Can I move to another plan?', 'What does the policy cover?', 'Compare both plans',
    'What are the other policy conditions?', 'Is it covered in another policy year?']) {
    assert.ok(!expandLay(ask).includes('multiple'), ask);
  }
});

// ---- R3 safety: the identity/schedule/contact filters still see the joined window
test('R3: a joined window that holds a schedule, identity or contact label is dropped, not returned', () => {
  const cases = [
    'Policy Schedule shows the sum insured chosen by the insured person.',
    'Name of the insured: Test Person One',
    'Write to the grievance cell at grievance@insurer.example for help.',
  ];
  for (const second of cases) {
    const body = packOf([
      { id: 'd1:p1:c0', documentId: 'd1', pageNumber: 1, text: 'The insurer will settle the claim within thirty days of the last document and' },
      { id: 'd1:p1:c1', documentId: 'd1', pageNumber: 1, text: second },
    ]);
    const found = insurerPackWindows({ body, match: line => !/@/.test(line), limit: 10 });
    assert.ok(found.every(x => !/policy schedule|name of the insured|@/i.test(x.line)), `${second} -> ${JSON.stringify(found.map(x => x.line))}`);
  }
});

test('R3: the passages route keeps one chunk per line source; chunk ids are not changed by the join', async () => {
  const { insurerPackLines } = await import('../src/backend/services/policy-evidence-service.js');
  const body = packOf([
    { id: 'd1:p1:c0', documentId: 'd1', pageNumber: 1, text: 'First chunk line of wording about notice.' },
    { id: 'd1:p1:c1', documentId: 'd1', pageNumber: 1, text: 'Second chunk line of wording about notice.' },
  ]);
  assert.deepEqual(insurerPackLines({ body, match: everything, limit: 10 }).map(x => x.chunkId), ['d1:p1:c0', 'd1:p1:c1']);
});
