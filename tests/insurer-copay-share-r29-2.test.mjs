import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { COPAY_SHARE_WORDING, expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';

// R29-2 (b): the co-payment rule printed as "bear N% of ..." with no co-payment word is read as co-payment text; the proportionate deduction
// "bears to" line is not. Synthetic packs only: every sentence is written for this file.

const HOUSEHOLD = 'hh-1';
const HOLDING = 'hold-1';
const VERSION = 'ver_copay_share_1';
const FILLER = [
  ['The company shall not be liable for any claim arising from war or nuclear risks.'],
  ['Grievances can be raised with the insurer within fifteen days of the decision.'],
];
function wordingFor(pages) {
  const texts = [...pages, ...FILLER].map(lines => lines.join('\n'));
  const body = {
    packVersion: 'e'.repeat(64), product: { productId: 'prod_copay_share' }, version: { versionId: VERSION },
    documents: [{ documentId: 'doc_cs', sha256: 'd'.repeat(64), pages: texts.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: texts.map((text, i) => ({ id: `doc_cs:p${i + 1}:c0`, documentId: 'doc_cs', pageNumber: i + 1, text })),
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

test('B1 COPAY_SHARE_WORDING: the co-payment rule shapes match; the proportion, meaning, deductible and cost shapes do not', () => {
  for (const line of [
    'ii) Availing treatment in Zone I will have to bear 10% of each and every claim.',
    'then, the Insured Person shall bear 10% or 20% respectively of the eligible claim amount payable under this section',
    'If opted voluntarily by You, You shall bear 10%/ 20% of co-payment for each and every claim',
    'then the Policyholder / Insured Person shall bear a Co-Payment of 10% on each and every claim',
    'Insured Person shall bear speci�ed percentage of admissible Claim amount under each and every Claim',
    'the policyholder/insured will bear a specified percentage of the admissible claims amount.',
  ]) assert.ok(COPAY_SHARE_WORDING.test(line), line);
  for (const line of [
    'shall be payable in the same proportion as the admissible rate per day bears to the actual rate per day of room rent charges.',
    'the same proportion as the eligible rent bears to the rent actually charged.',
    'the Policyholder/Insured Person shall bear a rateable proportion of the total Associated Medical Expenses',
    'shall bear such meaning wherever it may appear.',
    'the Insured Person shall bear on his / her own account an amount equal to the opted Deductible',
    'You shall bear cost of such consultation.',
  ]) assert.ok(!COPAY_SHARE_WORDING.test(line), line);
});

test('B2 a co-payment question ranks the "bear 10% of each claim" line and never the "bears to" proportion line', async () => {
  const zone = 'ii) Availing treatment in Zone I will have to bear 10% of each and every claim.';
  const ratio = 'All associated medical expenses are reduced in the same proportion as the eligible rent bears to the rent actually charged.';
  for (const q of ['Is there a co-payment?', 'Kya claim par mujhe kuch hissa khud dena padega, matlab co-pay hai?']) {
    const out = await ranked([[zone], [ratio]], q);
    assert.ok(out.some(x => x.line === zone && x.score > 0), `${q}: ${JSON.stringify(out.map(x => x.line))}`);
    assert.ok(!out.some(x => x.line === ratio), `${q}: ratio line is a candidate`);
  }
});
