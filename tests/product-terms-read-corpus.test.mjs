import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, later, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { PRODUCT_TERMS_READ_JOB_KIND, productTermsReadMarkerKey } from '../src/backend/services/product-terms-read-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createModelGateway } from '../src/features/ai-analysis/model-gateway.js';
import { PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { AI_CONTRACT_VERSION } from '../src/features/ai-analysis/responsibility-matrix.js';
import { PROMPT_VERSION } from '../src/features/ai-analysis/prompts.js';
import { stripInstructionLines } from '../src/features/policy-record/product-read/model-form.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { loadCorpus, loadPoisoned } from './fixtures/product-wordings/index.mjs';

// Corpus proof for the product_terms_read job (TPR S1, W3 B3 phase 2): the job runs the REAL B2 readers (PRODUCT_READ_PIPELINE, the service default)
// on the synthetic DEV wording corpus, with scripted model replies served through a real fixture gateway (so the output seal and validator run).
// It proves the stored path and the quarantine path end to end on PostgreSQL. It cannot prove real model precision: the replies are scripted.
// No provider, key, network or paid call. Synthetic data only. Needs PostgreSQL.

const opts = postgresTestOptions();
const ENV = {
  HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: 'synthetic-notice-secret-0123456789',
  REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real', REFERENCE_DATA_TIMEOUT_MS: '150',
  PRODUCT_TERMS_READ_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true',
};
const METADATA = Object.freeze({
  contractVersion: AI_CONTRACT_VERSION, promptVersion: PROMPT_VERSION, mode: 'fixture', provider: 'fixture', model: 'fixture', modelVersion: 'fixture',
  inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, latencyMs: 0, costUsd: 0,
});
const collapse = text => text.replace(/\s+/g, ' ').trim();
const pageNumberOf = pageRef => Number(String(pageRef).replace(/^p/, '').split('.')[0]);

// Same scripted-reply rule as the B2 gate test (tests/product-terms-s1-gate.test.mjs): answer with the rows of this document whose page is in the call
// and whose key was asked for, pointing page_ref at the fragment that holds the quote.
function stubFromReplies(replies, documentId, counter) {
  return ({ input }) => {
    counter.calls += 1;
    const { keys, pages } = input.payload;
    const terms = [];
    for (const row of replies) {
      if (row.document_id !== documentId || !keys.includes(row.term_key)) continue;
      const holders = pages.filter(page => page.page === pageNumberOf(row.page_ref));
      if (holders.length === 0) continue;
      const holder = holders.find(page => collapse(page.text).includes(collapse(row.quote))) ?? holders[0];
      terms.push({
        term_key: row.term_key, status: row.status, value_kind: row.value_kind, value_text: row.value_text, per: row.per,
        conditions: row.conditions, page_ref: holder.ref, quote: row.quote,
      });
    }
    return { output: { status: terms.length > 0 ? 'extracted_unverified' : 'unknown', terms }, metadata: METADATA };
  };
}

// One household with a read-ready holding linked to the corpus pack's version; the service runs with its default (real) pipeline.
async function world(t, item) {
  const pack = parsePack(item.raw);
  const versionId = pack.version.versionId;
  const { db, handle } = await freshDatabase(t);
  const ids = await seedWorld(handle.pool, 'a');
  const state = { documentId: null, calls: 0 };
  const gateway = {
    enabled: true,
    candidates: () => [{ provider: 'anthropic', model: 'fixture' }],
    worstReservationUsd: () => 0,
    async callRouted({ task, input, authorize }) {
      if (!(await authorize('anthropic'))) return { output: { status: 'unknown', terms: [] }, metadata: { calls: 0, unavailableReason: 'consent_required' } };
      const reader = task === PRODUCT_TERMS_READ_A_TASK ? 'model_a' : 'model_b';
      const scripted = createModelGateway({
        mode: 'fixture', limits: { maxInputBytes: 48_000, maxOutputTokens: 8_192 },
        fixtures: { [task]: stubFromReplies(item.replies[reader], state.documentId, state) },
      });
      return scripted.execute({ task, input, reservationUsd: 0 });
    },
  };
  const client = { read: async () => ({ data: pack }) };
  const services = createBackendServices(db, { env: ENV, productReadGateway: gateway, referenceClient: client, onWarn: () => {} });
  const holding = await services.policyHoldings.create({ householdId: ids.household, adultId: ids.adult, documentId: ids.document, kind: 'retail_health', policyId: ids.policy });
  holding.householdId = ids.household;
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: ids.household, subject_adult_id: ids.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  await services.fssHandoffs.link({ householdId: ids.household, holdingId: holding.id, productId: pack.product.productId, versionId, matchedBy: 'uin', confidence: 'high' });
  await db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, fss_handoff_id, fss_version_id, created_at, updated_at, decided_at, attempts) VALUES (?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, 1)`,
    ['fssh-a', ids.household, holding.id, 'req-ptr-a-0001', 'fss-h-a', versionId, later, later, later]);
  const pagesBody = {
    packVersion: pack.packVersion, product: { productId: pack.product.productId }, version: { versionId },
    documents: pack.documents.map(document => ({ documentId: document.documentId, sha256: document.sha256, pages: document.sourcePages.map(page => ({ pageNumber: page.pageNumber, pageSha256: page.pageSha256 })) })), chunks: [],
  };
  await services.referenceCache.put({ key: packCacheKey('pages', versionId), body: pagesBody, signature: signatureFor(pagesBody) });
  const reads = () => db.many('SELECT document_sha256, reader, term_key, page_sha256 FROM product_term_reads WHERE superseded_at IS NULL');
  const markerRow = document => db.one('SELECT key FROM reference_cache WHERE key = ?', [productTermsReadMarkerKey({ versionId, documentSha: document.sha256 })]);
  // Claims every queued job and runs it with the scripted replies of that job's document.
  const runQueued = async () => {
    const results = [];
    for (;;) {
      const job = await services.jobQueue.claim({ workerId: 'worker-corpus', kinds: [PRODUCT_TERMS_READ_JOB_KIND] });
      if (!job) return results;
      state.documentId = pack.documents.find(document => document.sha256 === job.payload.documentSha)?.documentId ?? null;
      try { results.push({ job, result: await services.productTermsRead.run({ job }) }); } finally {
        await services.jobQueue.complete({ id: job.id, workerId: 'worker-corpus', attempt: job.attempt });
      }
    }
  };
  return { pack, state, services, holding, reads, markerRow, runQueued };
}

test('corpus pack: the real readers store rows anchored to the pack pages, set a marker per document, and use the scripted model calls', opts, async t => {
  const [item] = loadCorpus({ split: 'dev' });
  const w = await world(t, item);
  const queued = await w.services.productTermsRead.queueFor({ holding: w.holding });
  assert.equal(queued.queued, w.pack.documents.length);
  const results = await w.runQueued();
  assert.equal(results.length, w.pack.documents.length);
  for (const { result } of results) assert.equal(result.outcome, 'stored');
  const rows = await w.reads();
  assert.ok(rows.length > 0, 'the corpus pack yields stored rows');
  assert.ok(w.state.calls > 0, 'the model readers ran through the fixture gateway');
  for (const row of rows) {
    const document = w.pack.documents.find(candidate => candidate.sha256 === row.document_sha256);
    assert.ok(document, 'a row belongs to a document of this pack');
    assert.ok(document.sourcePages.some(page => page.pageSha256 === row.page_sha256), 'page_sha256 comes from the pack');
  }
  for (const document of w.pack.documents) assert.ok(await w.markerRow(document), 'a stored document has a marker');
});

test('corpus pack: a second pull is already_read and makes zero model calls', opts, async t => {
  const [item] = loadCorpus({ split: 'dev' });
  const w = await world(t, item);
  await w.services.productTermsRead.queueFor({ holding: w.holding });
  await w.runQueued();
  const before = { calls: w.state.calls, rows: (await w.reads()).length };
  const again = await w.services.productTermsRead.queueFor({ holding: w.holding });
  assert.deepEqual(again, { outcome: 'already_read', queued: 0 });
  assert.deepEqual(await w.runQueued(), []);
  for (const document of w.pack.documents) {
    const result = await w.services.productTermsRead.run({ job: {
      id: 'job-direct-2', kind: PRODUCT_TERMS_READ_JOB_KIND, householdId: w.holding.householdId,
      payload: { holdingId: w.holding.id, versionId: w.pack.version.versionId, documentSha: document.sha256 },
    } });
    assert.equal(result.outcome, 'already_read');
  }
  assert.equal(w.state.calls, before.calls);
  assert.equal((await w.reads()).length, before.rows);
});

test('poisoned pack: a document with an instruction line is quarantined whole, 0 rows and 0 model calls, marker written', opts, async t => {
  const [item] = loadPoisoned();
  const w = await world(t, item);
  const poisoned = w.pack.documents.filter(document => document.sourcePages.some(page => stripInstructionLines(page.text).stripped > 0));
  assert.ok(poisoned.length > 0, 'the poisoned fixture holds at least one steering line');
  await w.services.productTermsRead.queueFor({ holding: w.holding });
  const results = await w.runQueued();
  for (const document of poisoned) {
    const hit = results.find(({ job }) => job.payload.documentSha === document.sha256);
    assert.equal(hit.result.outcome, 'quarantined');
    assert.ok(hit.result.counts.stripped > 0);
    assert.ok(await w.markerRow(document), 'a quarantined document has a marker');
  }
  const rows = await w.reads();
  assert.deepEqual(rows.filter(row => poisoned.some(document => document.sha256 === row.document_sha256)), []);
  if (poisoned.length === w.pack.documents.length) assert.equal(w.state.calls, 0);
});
