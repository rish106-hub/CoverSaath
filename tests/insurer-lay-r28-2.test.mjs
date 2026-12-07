import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';
import { expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';

// R28-2: IRDAI-sourced lay terms (room, boarding and nursing) in the synonym list, the room-category fold, and
// the ranked insurer-wording retrieval (lay terms at half weight, floor and heading topic taken from the unwidened question). Synthetic packs only.

const HOUSEHOLD = 'hh-1';
const HOLDING = 'hold-1';
const VERSION = 'ver_lay_1';
const FILLER = [
  'The company shall not be liable for any claim arising from war or nuclear risks.',
  'Cataract surgery is covered up to the sum insured after a waiting period of 24 months.',
  'Grievances can be raised with the insurer within fifteen days of the decision.',
];
function wordingFor(lines) {
  const texts = [...lines, ...FILLER];
  const body = {
    packVersion: 'e'.repeat(64), product: { productId: 'prod_lay' }, version: { versionId: VERSION },
    documents: [{ documentId: 'doc_lay', sha256: 'd'.repeat(64), pages: texts.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: texts.map((text, i) => ({ id: `doc_lay:p${i + 1}:c0`, documentId: 'doc_lay', pageNumber: i + 1, text })),
  };
  return createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId: VERSION }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
}
const ranked = (lines, q) => wordingFor(lines).linesFor({
  householdId: HOUSEHOLD, holdingIds: [HOLDING], question: `${q} ${expandLay(q)}`.trim(), topicQuestion: q, limit: 10, mode: 'ranked',
});
const ROOM_Q = 'Is there a limit on room rent?';
const COPAY_Q = 'Is there a co-payment?';

test('L1: the R28-2 room entry expands; a co-payment question gets no R28-2 expansion; cost sharing is unchanged', () => {
  // R28-2: the co-payment 'bear admissible' entry was dropped: on a Hinglish co-pay question it ranked the proportionate-deduction "bears to" line above the own "Co-payment: nil." line.
  assert.equal(expandLay(COPAY_Q), '');
  assert.equal(expandLay(ROOM_Q), 'roomrent boarding nursing');
  assert.ok(expandLay('cost sharing').includes('copayment deductible'));
});

test('L2: room-category fold takes up to three qualifiers and leaves a consultation room alone', () => {
  assert.deepEqual(contentTerms('Private Single A/C room'), ['roomrent']);
  assert.deepEqual(contentTerms('consultation room'), ['consultation', 'room']);
});

test('L3: a room rent question reaches the private-room and the boarding and nursing lines', async () => {
  const A = 'Expenses for a Private Single A/C room are payable up to the eligible category.';
  const B = 'Boarding and nursing charges are payable as per the hospital tariff.';
  const out = await ranked([A, B], ROOM_Q);
  for (const line of [A, B]) {
    const hit = out.find(item => item.line === line);
    assert.ok(hit && hit.score > 0, `${line} :: ${JSON.stringify(out.map(x => [x.line, x.score]))}`);
  }
});

test('L5: must-not: lay words do not outrank the room rent line', async () => {
  // R28-2: 'room charges' already folds to roomrent on base (pre-existing CANON), so the must-not line uses a bare 'consultation room'.
  const top = 'Room rent is payable up to 1% of the sum insured per day.';
  const out = await ranked([top, 'Nursing home means a hospital registered under local law.', 'The consultation room is available on the ground floor of the hospital.'], ROOM_Q);
  assert.equal(out[0].line, top, JSON.stringify(out.map(x => [x.line, x.score])));
});

test('L6: the floor is kept for a co-payment line', async () => {
  const line = 'Co-payment of 10% applies to every claim.';
  const hit = (await ranked([line], COPAY_Q)).find(item => item.line === line);
  assert.ok(hit, 'line missing');
  assert.equal(hit.floor, true);
});

test('L7: a line with the question words scores above a line with only lay words', async () => {
  const A = 'Room rent is payable as per actuals.';
  const B = 'Boarding and nursing are payable as per actuals.';
  const out = await ranked([A, B], ROOM_Q);
  const a = out.find(item => item.line === A);
  const b = out.find(item => item.line === B);
  assert.ok(a && b, JSON.stringify(out.map(x => [x.line, x.score])));
  assert.ok(a.score > b.score, `${a.score} vs ${b.score}`);
});
