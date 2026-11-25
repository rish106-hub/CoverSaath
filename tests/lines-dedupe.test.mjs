import test from 'node:test';
import assert from 'node:assert/strict';
import { createInsurerWording, lineDedupeKey } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';

// n162: the same sentence from two pages (hyphen spacing differs) must not fill both quote slots. Synthetic text only.
const VERSION = 'ver_dd_1';
const A = 'Restore benefit (Add-on) provides restoration of the sum insured once in a policy year.';
const B = 'Restore benefit (Add- on) provides restoration of the sum insured once in a policy year.';
const C = 'Unlimited Restore (Add on): Provides unlimited restoration of the sum insured in a policy year.';

const wordingFor = lines => {
  const body = {
    packVersion: 'f'.repeat(64), product: { productId: 'p' }, version: { versionId: VERSION },
    documents: [{ documentId: 'd', sha256: 'd'.repeat(64), pages: lines.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: lines.map((text, i) => ({ id: `d:p${i + 1}:c0`, documentId: 'd', pageNumber: i + 1, text })),
  };
  const cache = new Map([[packCacheKey('pages', VERSION), { body, signature: signatureFor(body) }]]);
  return createInsurerWording({
    referenceCache: { get: async key => cache.get(key) ?? null },
    fssHandoffs: { linkFor: async () => ({ householdId: 'h', versionId: VERSION }) },
    holdingRepository: { getHolding: async () => ({ documentId: 'doc' }), readableDocuments: async () => new Set(['doc']) },
  });
};

test('lineDedupeKey ignores hyphen spacing, case, whitespace and punctuation', () => {
  assert.equal(lineDedupeKey('Add-on'), lineDedupeKey('Add- on'));
  assert.equal(lineDedupeKey('Add-on'), lineDedupeKey('add -ON'));
  assert.equal(lineDedupeKey('Add  on.'), lineDedupeKey('Add-on'));
  assert.notEqual(lineDedupeKey('Add-on cover'), lineDedupeKey('Add-on covers'));
});

for (const mode of ['floor', 'ranked']) {
  test(`linesFor (${mode}): near-identical lines from two pages keep one, next distinct line is selected`, async () => {
    const out = await wordingFor([A, B, C]).linesFor({ householdId: 'h', holdingIds: ['x'], question: 'restore sum insured add on', limit: 2, mode });
    assert.equal(out.length, 2);
    assert.equal(out.filter(item => /Restore benefit/.test(item.line)).length, 1);
    assert.ok(out.some(item => /Unlimited Restore/.test(item.line)));
  });
}
