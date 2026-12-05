import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { postgresTestOptions, freshDatabase } from './support/pg.mjs';
import { seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ReferenceCacheRepository } from '../src/backend/repositories/reference-cache-repository.js';
import { createFssHandoffService } from '../src/backend/services/fss-handoff-service.js';
import { createHoldingProductService, chunkExport, MAX_CHUNKS, exportCacheKey } from '../src/backend/services/holding-product-service.js';
import { prepareReferenceImport } from '../src/backend/services/reference-data-import.js';
import { createInsuranceDataClient } from '../src/integrations/index.js';
import { signNotice } from '../src/integrations/insurance-data/index.js';
import { serviceEventLevel } from '../src/shared/logging/logger.js';

// #431: chunkExport silently dropped every chunk past MAX_CHUNKS. It now reports the loss once through onTruncated, and both callers log a
// warn event with counts only (never a uin, product, version or household id). Output under the cap must equal the base chunker byte for byte.
// Synthetic text only. The FSS pull test needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const BASE_SHA = 'e5643f8';
const pageOf = (n, text = 'Synthetic clause text.') => ({ pageNumber: n, text });
const manyPages = count => [{ documentId: 'doc-big', sourcePages: Array.from({ length: count }, (_, i) => pageOf(i + 1, `Synthetic clause ${i}.`)) }];

test('E1: past the cap the array is MAX_CHUNKS long and onTruncated fires once with the exact dropped count', () => {
  assert.equal(MAX_CHUNKS, 3000);
  const calls = [];
  const chunks = chunkExport(manyPages(MAX_CHUNKS + 123), { onTruncated: info => calls.push(info) });
  assert.equal(chunks.length, MAX_CHUNKS);
  assert.deepEqual(calls, [{ kept: MAX_CHUNKS, dropped: 123 }]);
  // The same cap hit without a callback still returns the plain array.
  assert.equal(chunkExport(manyPages(MAX_CHUNKS + 1)).length, MAX_CHUNKS);
});

test('E1: exactly at the cap loses nothing and reports nothing', () => {
  const calls = [];
  assert.equal(chunkExport(manyPages(MAX_CHUNKS), { onTruncated: info => calls.push(info) }).length, MAX_CHUNKS);
  assert.deepEqual(calls, []);
});

// The base chunker, read from git at the pinned base commit, with its imports pointed at this checkout.
async function baseChunker(t) {
  let source;
  try {
    source = execFileSync('git', ['show', `${BASE_SHA}:src/backend/services/holding-product-service.js`], { encoding: 'utf8' });
  } catch {
    t.skip(`base commit ${BASE_SHA} is not available in this clone`);
    return null;
  }
  const root = new URL('../src/backend/services/', import.meta.url);
  const rewritten = source.replace(/from '(\.\.?\/[^']+)'/g, (_, rel) => `from '${new URL(rel, root).href}'`);
  const file = join(mkdtempSync(join(tmpdir(), 'i431-base-')), 'holding-product-service-base.mjs');
  writeFileSync(file, rewritten);
  return (await import(pathToFileURL(file).href)).chunkExport;
}

test('E2: under the cap onTruncated is never called and the output deep-equals the base chunker', async t => {
  const base = await baseChunker(t);
  if (!base) return;
  const long = Array.from({ length: 60 }, (_, i) => `Clause ${i} says the insurer pays for covered treatment up to the sum insured.`).join(' ');
  const documents = [
    { documentId: 'doc-a', sourcePages: [pageOf(1, long), pageOf(2, `${long}\n\n${'x'.repeat(2500)}\n\nShort paragraph.`), pageOf(3, '   ')] },
    { documentId: 'doc-b', sourcePages: [pageOf(1, 'One short page.')] },
    ...manyPages(2900),
  ];
  let called = 0;
  const now = chunkExport(documents, { onTruncated: () => { called += 1; } });
  assert.equal(called, 0);
  assert.ok(now.length > 2900 && now.length < MAX_CHUNKS);
  assert.deepEqual(now, base(documents));
});

// --- E3: importReference (import mode, in-memory cache) ---

const SHA = 'a'.repeat(64);
const UIN = 'SYNHLIP00001V012526';
// The parsers allow at most 500 pages per document, so an oversize wording is spread over several documents.
const PAGES_PER_DOCUMENT = 500;
const spread = pageCount => Array.from({ length: Math.ceil(pageCount / PAGES_PER_DOCUMENT) }, (_, d) => ({ d, count: Math.min(PAGES_PER_DOCUMENT, pageCount - d * PAGES_PER_DOCUMENT) }));
const exportWith = pageCount => ({
  export_version: SHA,
  product: { product_id: 'prod-syn', product_name: 'Synthetic Care', insurer_id: 'ins-syn', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
  documents: spread(pageCount).map(({ d, count }) => ({
    document_id: `${d}`.padStart(64, 'a'), version_id: 'rawdoc-aaaaaaaaaaaaaaaa', wording_version: 'aaaaaaaa', sha256: `${d}`.padStart(64, 'a'), media_type: 'application/pdf', source_observed_at: '2026-11-14T00:00:00.000Z', synthetic: true,
    source_pages: Array.from({ length: count }, (_, i) => ({ page_number: i + 1, text: `Synthetic wording page ${d}-${i}.`, content_sha256: SHA, parser_version: 'pdfplumber-extract.py-v1', extraction_status: 'extracted', tables_json: [] })),
  })),
});
function memoryCache() {
  const rows = new Map();
  return {
    rows,
    async get(key) { return rows.get(key) ?? null; },
    async put({ key, etag = null, body, signature }) { rows.set(key, { key, etag, body, signature, fresh: true }); return rows.get(key); },
    async acquireLease() { return true; },
    async releaseLease() {},
  };
}
async function importWith(pageCount, onEvent) {
  const cache = memoryCache();
  const file = { format: 'reference-import-v1', data_class: 'owner_approved', rights_reference: 'FSS ADR 0003 public insurer documents', entries: [{ endpoint: 'products.exportByUin', params: { uin: UIN }, response: exportWith(pageCount) }] };
  for (const row of prepareReferenceImport(file, { allowOwnerApproved: true })) await cache.put({ key: row.key, etag: 'import-owner_approved-test', body: row.body, signature: row.signature });
  const service = createHoldingProductService({
    repository: { profileUin: async () => UIN }, policyHoldings: {}, policyProfiles: {}, referenceCache: cache, jobQueue: {}, ocr: {},
    env: { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true' }, ...(onEvent ? { onEvent } : {}),
  });
  return { cache, result: await service.importReference({ householdId: 'hh-syn', policyProfileId: 'pp-syn' }) };
}

test('E3: importReference reports reference.chunks_truncated with counts only when the export is oversize', async () => {
  const events = [];
  const { cache, result } = await importWith(MAX_CHUNKS + 7, event => events.push(event));
  assert.equal(result.chunks, MAX_CHUNKS);
  assert.equal(cache.rows.get(exportCacheKey(UIN)).body.chunks.length, MAX_CHUNKS);
  assert.deepEqual(events, [{ type: 'reference.chunks_truncated', chunks: MAX_CHUNKS, count: 7 }]);
  assert.ok(!JSON.stringify(events).includes(UIN) && !JSON.stringify(events).includes('prod-syn') && !JSON.stringify(events).includes('hh-syn'));
});

test('E3: an export under the cap emits nothing, and a service built without onEvent still imports an oversize export', async () => {
  const events = [];
  assert.equal((await importWith(5, event => events.push(event))).result.chunks, 5);
  assert.deepEqual(events, []);
  assert.equal((await importWith(MAX_CHUNKS + 1)).result.chunks, MAX_CHUNKS);
});

// --- E4: FSS pack pull on a real database ---

const SECRET = 'synthetic-notice-secret-0123456789';
const VERSION = 'ver_pack_1';
const SHA_DOC = 'd'.repeat(64);
const SHA_PAGE = 'e'.repeat(64);
const ENV = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: SECRET, REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real', REFERENCE_DATA_TIMEOUT_MS: '150' };
const rawPack = pageCount => ({
  pack_version: 'f'.repeat(64),
  product: { product_id: 'prod_pack_1', product_name: 'Synthetic Plan', insurer_id: 'ins_pack_1', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
  version: { version_id: VERSION, wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
  documents: spread(pageCount).map(({ d, count }) => ({ document_id: `doc_pack_${d}`, sha256: SHA_DOC, pages: Array.from({ length: count }, (_, i) => ({ page_number: i + 1, text: `Synthetic pack page ${d}-${i}.`, page_sha256: SHA_PAGE })) })),
  facts: [],
  limitations: [],
});

async function pullWith(t, pageCount, onEvent) {
  const reader = createInsuranceDataClient({ env: ENV, fetchImpl: async () => new Response(JSON.stringify(rawPack(pageCount)), { status: 200, headers: { 'content-type': 'application/json' } }) });
  const fresh = await freshDatabase(t);
  const a = await seedWorld(fresh.handle.pool, 'a');
  const services = createBackendServices(fresh.db, { env: ENV, referenceClient: reader });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const real = services.holdingPipelineRepository;
  const holdingRepository = {
    getHolding: async args => { const row = await real.getHolding(args); return row && { ...row, policyProfileId: 'pp-pack-test' }; },
    holdingDocument: args => real.holdingDocument(args),
    readableDocuments: args => real.readableDocuments(args),
    confirmedUin: async () => UIN,
    confirmedNames: async () => new Map(),
  };
  const requestRef = { requestId: null };
  const handoffClient = { create: async () => { throw new Error('not used'); }, get: async () => ({ handoffId: 'h-1', requestId: requestRef.requestId, state: 'matched', versionId: VERSION }) };
  const service = createFssHandoffService({
    repository: services.fssHandoffs, holdingRepository, jobQueue: services.jobQueue, referenceCache: new ReferenceCacheRepository(fresh.db),
    onPulled: async () => {}, env: ENV, client: handoffClient, reader, onEvent,
  });
  const { requestId } = await service.queueForHolding({ holding: { ...holding, householdId: a.household } });
  await services.fssHandoffs.recordAccepted({ requestId, fssHandoffId: 'h-1', state: 'accepted' });
  requestRef.requestId = requestId;
  const body = JSON.stringify({ handoff_id: 'h-1', request_id: requestId, state: 'matched', version_id: VERSION });
  await service.receiveNotice({ rawBody: body, header: signNotice(body, SECRET) });
  return { outcome: await service.pull({ householdId: a.household, holdingId: holding.id, requestId }), a, holding, requestId, db: fresh.db };
}

test('E4: an oversize pack pull emits fss.pack_chunks_truncated with counts only; a small pack emits nothing', opts, async t => {
  const events = [];
  const big = await pullWith(t, MAX_CHUNKS + 9, event => events.push(event));
  assert.equal(big.outcome, 'pulled');
  const truncated = events.filter(event => event.type === 'fss.pack_chunks_truncated');
  assert.deepEqual(truncated, [{ type: 'fss.pack_chunks_truncated', chunks: MAX_CHUNKS, count: 9 }]);
  const serialised = JSON.stringify(truncated);
  for (const id of [VERSION, 'prod_pack_1', big.a.household, big.holding.id, big.requestId]) assert.ok(!serialised.includes(id));

  const smallEvents = [];
  assert.equal((await pullWith(t, 3, event => smallEvents.push(event))).outcome, 'pulled');
  assert.deepEqual(smallEvents.filter(event => event.type === 'fss.pack_chunks_truncated'), []);
});

// --- E5: both names log at warn ---

test('E5: both truncation events are warn level, with or without fields', () => {
  for (const name of ['reference.chunks_truncated', 'fss.pack_chunks_truncated']) {
    assert.equal(serviceEventLevel(name), 'warn');
    assert.equal(serviceEventLevel(name, { chunks: MAX_CHUNKS, count: 1 }), 'warn');
  }
});
