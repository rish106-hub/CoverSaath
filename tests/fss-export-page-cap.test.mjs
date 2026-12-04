import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProductExport, parsePack } from '../src/integrations/insurance-data/schemas.js';
import { chunkExport } from '../src/backend/services/holding-product-service.js';

// Page text cap for FSS export and pack pages (MAX_PAGE_TEXT, 200,000 chars). Real wordings have dense table pages over
// 40,000 chars (one ManipalCigna wording page is 71,230), and a 40,000 cap refused the whole export. Synthetic text only.

const SHA = 'b'.repeat(64);
const SHA_PAGE = 'e'.repeat(64);
const REFUSED = { code: 'REFERENCE_DATA_RESPONSE_INVALID' };

const exportWith = text => ({
  export_version: SHA,
  product: { product_id: 'prod-dense', product_name: 'Synthetic Dense Plan', insurer_id: 'ins-syn', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
  documents: [{
    document_id: 'doc-1', version_id: 'ver-1', wording_version: 'SYN-v1', sha256: SHA, media_type: 'application/pdf', source_observed_at: '2026-01-01T00:00:00.000Z', synthetic: true,
    source_pages: [{ page_number: 1, text, content_sha256: SHA, parser_version: 'p1', extraction_status: 'extracted', tables_json: [] }],
  }],
});

const packWith = text => ({
  pack_version: 'f'.repeat(64),
  product: { product_id: 'prod-dense', product_name: 'Synthetic Dense Plan', insurer_id: 'ins-syn', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
  version: { version_id: 'ver-1', wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
  documents: [{ document_id: 'doc-1', sha256: SHA, pages: [{ page_number: 1, text, page_sha256: SHA_PAGE }] }],
  facts: [],
  limitations: [],
});

test('(a) export: a 71,230 char page is accepted', () => {
  const parsed = parseProductExport(exportWith('x'.repeat(71_230)));
  assert.equal(parsed.documents[0].sourcePages[0].text.length, 71_230);
});

test('(b) export: exactly 200,000 chars is accepted, 200,001 is refused', () => {
  assert.equal(parseProductExport(exportWith('x'.repeat(200_000))).documents[0].sourcePages[0].text.length, 200_000);
  assert.throws(() => parseProductExport(exportWith('x'.repeat(200_001))), REFUSED);
});

test('(c) pack: a 71,230 char page and exactly 200,000 chars are accepted, 200,001 is refused', () => {
  assert.equal(parsePack(packWith('x'.repeat(71_230))).documents[0].sourcePages[0].text.length, 71_230);
  assert.equal(parsePack(packWith('x'.repeat(200_000))).documents[0].sourcePages[0].text.length, 200_000);
  assert.throws(() => parsePack(packWith('x'.repeat(200_001))), REFUSED);
});

test('(d) chunkExport: a 71,230 char page yields chunks of at most 1200 chars that cover the page without crossing pages', () => {
  const sentence = 'Clause number covers the listed treatment up to the stated limit. ';
  const pageOne = sentence.repeat(Math.ceil(71_230 / sentence.length)).slice(0, 71_230);
  const pageTwo = 'Second page waiting period applies to all listed procedures.';
  const chunks = chunkExport([{ documentId: 'doc-1', sourcePages: [{ pageNumber: 1, text: pageOne }, { pageNumber: 2, text: pageTwo }] }]);
  const squash = value => value.replace(/\s+/g, '');
  const onPageOne = chunks.filter(chunk => chunk.pageNumber === 1);
  const onPageTwo = chunks.filter(chunk => chunk.pageNumber === 2);
  assert.ok(onPageOne.length > 50);
  for (const chunk of chunks) assert.ok(chunk.text.length <= 1200, `chunk ${chunk.id} is ${chunk.text.length} chars`);
  assert.equal(squash(onPageOne.map(chunk => chunk.text).join('')), squash(pageOne));
  assert.equal(squash(onPageTwo.map(chunk => chunk.text).join('')), squash(pageTwo));
  for (const chunk of chunks) assert.match(chunk.id, new RegExp(`:p${chunk.pageNumber}:c`));
});
