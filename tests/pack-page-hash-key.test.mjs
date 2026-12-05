// FU2: pack page-hash readers accept the FSS export cache key (contentSha256) as well as the pack cache key (pageSha256).
// Why: cached FSS export packs name the page hash contentSha256, so insurer lines were silently dropped. Synthetic text only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { insurerPackLines, insurerPackWindows } from '../src/backend/services/policy-evidence-service.js';

const PAGE_HASH = 'b'.repeat(64);
const WORDING = 'The insurer shall not pay for treatment of cataract during the first two years of continuous cover under this policy.';
const bodyWith = pageHashFields => ({
  documents: [{ documentId: 'd1', pages: [{ pageNumber: 3, ...pageHashFields }] }],
  chunks: [{ id: 'd1:p3:c0', documentId: 'd1', pageNumber: 3, text: WORDING }],
});
const everything = () => true;

test('FU2-1: insurerPackLines reads a page that carries only contentSha256', () => {
  const found = insurerPackLines({ body: bodyWith({ contentSha256: PAGE_HASH }), match: everything, limit: 5 });
  assert.equal(found.length, 1);
  assert.equal(found[0].pageSha256, PAGE_HASH);
  assert.equal(found[0].line, WORDING);
});

test('FU2-2: insurerPackWindows reads a page that carries only contentSha256', () => {
  const found = insurerPackWindows({ body: bodyWith({ contentSha256: PAGE_HASH }), match: everything, limit: 5 });
  assert.equal(found.length, 1);
  assert.equal(found[0].pageSha256, PAGE_HASH);
});

test('FU2-3: a page with neither hash key, or a non-64-hex hash, yields no line', () => {
  for (const fields of [{}, { contentSha256: 'not-a-hash' }]) {
    assert.deepEqual(insurerPackLines({ body: bodyWith(fields), match: everything, limit: 5 }), []);
    assert.deepEqual(insurerPackWindows({ body: bodyWith(fields), match: everything, limit: 5 }), []);
  }
});
